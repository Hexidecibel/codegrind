// =============================================================================
// listen.service — the Listen drill (see shared/listen.ts for the levels)
// =============================================================================
//   hint     ONE small model call, user-initiated (button, or the live coach
//            the user switched on). Gated by level; levels 1-2 pass gateHint.
//   reveal   level 0: the cached primer for the user's own pick. $0, never
//            generates.
//   extract  ONE small model call: a messy transcript → clean problem cards and
//            follow-ups, leak-gated. User-initiated, or the topic watch the
//            user armed (capped per session).
//   history  recent sessions.
//
// Writes listen_sessions (the session aggregate: cost includes extraction) and
// listen_cards (one row per problem card: level, live calls, classification).
// The pattern-history hook is read-side: today's miss topics pick up CARDS with
// maxLevel >= 3 (today.compute).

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
import {
  LISTEN_EXTRACT_LIVE_CAP,
  MAX_VARIANTS,
  assembleExtract,
  type ExtractCardRef,
  type ListenExtractResponse,
} from '../../shared/listen-extract.js';
import { getActiveLanguage, getPrimer } from './db.js';
import { profileFor } from './llm.language.js';
import { runListenHint } from './llm.listen.js';
import { runListenExtract } from './llm.listen-extract.js';
import { nextCardRecord, nextSessionAfterExtract, nextSessionRecord } from './listen.compute.js';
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
const cardIdOf = (x: unknown) => (typeof x === 'string' && /^[\w-]{1,40}$/.test(x) ? x : 'c1');
const strings = (x: unknown, n: number, max: number) =>
  Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string' && !!v.trim()).slice(-n).map((v) => v.trim().slice(0, max)) : [];

/** One call per card (and one extraction per session) at a time: a double click or an overlapping live call gets a 429. */
const inFlight = new Set<string>();

const metaCost = (meta: { servedModel: string; usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number } }) =>
  costOf(meta.servedModel, {
    inputTokens: meta.usage.inputTokens,
    outputTokens: meta.usage.outputTokens,
    cacheReadTokens: meta.usage.cachedInputTokens,
    cacheWriteTokens: meta.usage.cacheWriteInputTokens ?? 0,
  });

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
  const cardId = cardIdOf(body.cardId);
  const title = str(body.title, 120).trim();
  const variants = strings(body.variants, MAX_VARIANTS, 500);
  const key = `${id}:${cardId}`;
  if (inFlight.has(key)) throw new ListenError('A hint is already on its way.', 429);
  if (live && (store.getCard(id, cardId)?.liveCalls ?? 0) >= LISTEN_LIVE_CAP) {
    throw new ListenError(`The live coach is capped at ${LISTEN_LIVE_CAP} calls per problem.`, 429);
  }
  inFlight.add(key);
  try {
    const language = getActiveLanguage();
    const { result, meta } = await runListenHint({
      level,
      transcript,
      variants,
      thinking,
      pick,
      prior,
      languageName: LANGUAGE_META[language].displayName,
      fence: profileFor(language).promptFence,
    });
    const gated = gateHint(level, result.hint, result.pattern);
    const costUsd = metaCost(meta);
    const at = now();
    const card = nextCardRecord(store.getCard(id, cardId), {
      sessionId: id,
      cardId,
      ord: store.cardCount(id),
      title,
      transcript,
      variants,
      pick,
      level,
      identified: result.pattern,
      called: true,
      live,
      costUsd,
      language,
      now: at,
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
      now: at,
    });
    store.putSession(rec);
    store.putCard(card);
    return {
      sessionId: id,
      cardId,
      level,
      text: gated.text || '(no hint came back; try again)',
      pattern: canNamePattern(level) ? result.pattern : null,
      filtered: gated.filtered,
      costUsd,
      sessionCostUsd: rec.costUsd,
      hintCalls: card.hintCalls,
      liveCalls: card.liveCalls,
    };
  } finally {
    inFlight.delete(key);
  }
}

export function reveal(body: Record<string, unknown>, now = new Date()): ListenRevealResponse {
  if (!isListenTopic(body.pick)) throw new ListenError('Pick a pattern first.', 400);
  const transcript = str(body.transcript, 8000);
  const id = sessionIdOf(body.sessionId);
  const cardId = cardIdOf(body.cardId);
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
  store.putCard(
    nextCardRecord(store.getCard(id, cardId), {
      sessionId: id,
      cardId,
      ord: store.cardCount(id),
      title: str(body.title, 120).trim(),
      transcript,
      variants: strings(body.variants, MAX_VARIANTS, 500),
      pick: body.pick,
      level: 0,
      called: false,
      language,
      now,
    })
  );
  return {
    sessionId: id,
    cardId,
    pick: body.pick,
    primer: primer
      ? { cues: primer.recognitionCues, skeleton: primer.template, pitfalls: primer.pitfalls, example: primer.example }
      : null,
    language,
  };
}

function cardRefs(x: unknown): ExtractCardRef[] {
  if (!Array.isArray(x)) return [];
  return x
    .map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>) : {}))
    .filter((c) => typeof c.id === 'string' && /^[\w-]{1,40}$/.test(c.id))
    .map((c) => ({ id: c.id as string, title: str(c.title, 120), statement: str(c.statement, 1000) }))
    .slice(-12);
}

export async function extract(body: Record<string, unknown>, now = () => new Date()): Promise<ListenExtractResponse> {
  const transcript = str(body.transcript, 8000);
  if (!transcript.trim()) throw new ListenError('Say or paste something first.', 400);
  const cards = cardRefs(body.cards);
  const live = body.live === true;
  const id = sessionIdOf(body.sessionId);
  const key = `${id}:extract`;
  if (inFlight.has(key)) throw new ListenError('Already reading the transcript.', 429);
  if (live && (store.getSession(id)?.extractLiveCalls ?? 0) >= LISTEN_EXTRACT_LIVE_CAP) {
    throw new ListenError(`New-problem checks are capped at ${LISTEN_EXTRACT_LIVE_CAP} per session.`, 429);
  }
  inFlight.add(key);
  try {
    const { result, meta } = await runListenExtract({ transcript, cards });
    const costUsd = metaCost(meta);
    const out = assembleExtract(result, cards);
    const rec = nextSessionAfterExtract(store.getSession(id), { id, live, costUsd: costUsd ?? 0, language: getActiveLanguage(), now: now() });
    store.putSession(rec);
    return {
      sessionId: id,
      ...out,
      costUsd,
      sessionCostUsd: rec.costUsd,
      extractCalls: rec.extractCalls,
      extractLiveCalls: rec.extractLiveCalls,
    };
  } finally {
    inFlight.delete(key);
  }
}

export function history(): ListenSessionRow[] {
  return store.recentSessions(20);
}
