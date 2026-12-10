// =============================================================================
// listen.service — the Listen drill (see shared/listen.ts for the levels)
// =============================================================================
//   hint     ONE small model call, user-initiated (button, or the live coach
//            the user switched on). Gated by level; levels 1-2 pass gateHint.
//   reveal   level 0: the cached primer for the user's own pick. $0, never
//            generates.
//   history  recent sessions.
//
// Writes only listen_sessions. The pattern-history hook is read-side: today's
// miss topics pick up sessions with maxLevel >= 3 (today.compute).

import { nanoid } from 'nanoid';
import { costOf } from '../../shared/mock.js';
import { LANGUAGE_META } from '../../shared/languages.js';
import {
  canNamePattern,
  LISTEN_LIVE_CAP,
  clampLevel,
  gateHint,
  isListenTopic,
  type ListenHintResponse,
  type ListenRevealResponse,
  type ListenSessionRow,
} from '../../shared/listen.js';
import { getActiveLanguage, getPrimer } from './db.js';
import { profileFor } from './llm.language.js';
import { runListenHint } from './llm.listen.js';
import { nextSessionRecord } from './listen.compute.js';
import * as store from './listen.store.js';

export class ListenError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 429
  ) {
    super(message);
  }
}

const str = (x: unknown, max: number) => (typeof x === 'string' ? x.slice(0, max) : '');
const sessionIdOf = (x: unknown) => (typeof x === 'string' && /^[\w-]{6,40}$/.test(x) ? x : nanoid());

/** One call per session at a time: a double click or an overlapping live call gets a 429. */
const inFlight = new Set<string>();

export async function hint(body: Record<string, unknown>, now = () => new Date()): Promise<ListenHintResponse> {
  const transcript = str(body.transcript, 8000);
  if (!transcript.trim()) throw new ListenError('Say or type the problem first.', 400);
  const level = clampLevel(body.level);
  if (level < 1) throw new ListenError('Level 0 is Silent: no AI. Use Reveal, or raise the level.', 400);
  const thinking = str(body.thinking, 4000);
  const pick = isListenTopic(body.pick) ? body.pick : null;
  const prior = Array.isArray(body.prior) ? body.prior.filter((p): p is string => typeof p === 'string').slice(-4) : [];
  const live = body.live === true;
  const id = sessionIdOf(body.sessionId);
  if (inFlight.has(id)) throw new ListenError('A hint is already on its way.', 429);
  if (live && (store.getSession(id)?.liveCalls ?? 0) >= LISTEN_LIVE_CAP) {
    throw new ListenError(`The live coach is capped at ${LISTEN_LIVE_CAP} calls per problem.`, 429);
  }
  inFlight.add(id);
  try {
    const language = getActiveLanguage();
    const { result, meta } = await runListenHint({
      level,
      transcript,
      thinking,
      pick,
      prior,
      languageName: LANGUAGE_META[language].displayName,
      fence: profileFor(language).promptFence,
    });
    const gated = gateHint(level, result.hint, result.pattern);
    const costUsd = costOf(meta.servedModel, {
      inputTokens: meta.usage.inputTokens,
      outputTokens: meta.usage.outputTokens,
      cacheReadTokens: meta.usage.cachedInputTokens,
      cacheWriteTokens: meta.usage.cacheWriteInputTokens ?? 0,
    });
    const rec = nextSessionRecord(store.getSession(id), {
      id,
      transcript,
      thinking,
      pick,
      level,
      identified: result.pattern,
      called: true,
      live,
      costUsd,
      language,
      now: now(),
    });
    store.putSession(rec);
    return {
      sessionId: id,
      level,
      text: gated.text || '(no hint came back; try again)',
      pattern: canNamePattern(level) ? result.pattern : null,
      filtered: gated.filtered,
      costUsd,
      sessionCostUsd: rec.costUsd,
      hintCalls: rec.hintCalls,
      liveCalls: rec.liveCalls,
    };
  } finally {
    inFlight.delete(id);
  }
}

export function reveal(body: Record<string, unknown>, now = new Date()): ListenRevealResponse {
  if (!isListenTopic(body.pick)) throw new ListenError('Pick a pattern first.', 400);
  const transcript = str(body.transcript, 8000);
  const id = sessionIdOf(body.sessionId);
  const language = getActiveLanguage();
  const primer = getPrimer(language, body.pick);
  store.putSession(
    nextSessionRecord(store.getSession(id), {
      id,
      transcript,
      thinking: str(body.approach, 4000),
      pick: body.pick,
      level: 0,
      called: false,
      language,
      now,
    })
  );
  return {
    sessionId: id,
    pick: body.pick,
    primer: primer
      ? { cues: primer.recognitionCues, skeleton: primer.template, pitfalls: primer.pitfalls, example: primer.example }
      : null,
    language,
  };
}

export function history(): ListenSessionRow[] {
  return store.recentSessions(20);
}
