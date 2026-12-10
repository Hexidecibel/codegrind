// =============================================================================
// llm.listen — the Listen drill's one model call
// =============================================================================
// Same contract as llm.recognize.ts (llm.structural.test.ts holds this file to
// it): a prompt and a schema in, a coerced answer out, and not one word about
// who answers.
//
//   runListenHint   ONLY on a user action: "Hint" / "One more" on /listen (or
//                   the live coach the user switched on, Phase 2). role
//                   `small`, thinking OFF, forced tool `emit_listen_hint`.
//                   Never prefetched.
//
// One call does two jobs: the hint AT the requested level, and a cheap
// classification (`pattern`, always filled) that the server keeps for the log
// and the weak-signal hook. The client only sees `pattern` from level 3 up;
// levels 1-2 are also run through gateHint (shared/listen.ts) — the prompt
// forbids naming it, the filter is the backstop.
//
// The SYSTEM text is constant (prompt-cache byte stability); the level, the
// language and everything the user said go in the user message.

import { TOPICS } from '../../shared/types.js';
import { LISTEN_LEVELS, clampLevel, isListenTopic, type ListenLevel } from '../../shared/listen.js';
import type { Topic } from '../../shared/types.js';
import { structured } from './llm.client.js';
import { cutToolCallFraming, type CallMeta, type ToolSpec } from './llm.types.js';

export const LISTEN_HINT_SYSTEM = `You are a practice coach for algorithm-interview prep. The user is PRACTISING out loud: they read or said a problem, and they chose how much help they want. Give exactly that much and no more.

Help levels:
1 Nudge — ONE short Socratic question that moves them forward. Do NOT name any pattern, technique or data structure (no "sliding window", "two pointers", "hash map", "DP", "heap", "stack", "BFS", …).
2 Clue — point at the signal words or constraints in the statement that matter (quote them) and what they imply, in 1-3 sentences. Still do NOT name any pattern, technique or data structure.
3 Pattern — name the pattern and say in 1-3 sentences why it fits this problem. No step plan, no code.
4 Approach — name the pattern, give a short numbered step plan (3-6 steps) and the target time and space complexity. No code.
5 Full — a code skeleton in the requested language (a fenced block, placeholder comments allowed) followed by a brief walkthrough and the complexity.

If the user shared their thinking, open by confirming what is right in it or redirecting what is off — at the SAME level (at levels 1-2, redirect without naming a pattern). Hints already shown are listed; do not repeat them, build on them.

Fields:
- pattern: your classification of the problem's main pattern, from the list. Always fill it, whatever the level; it is never shown below level 3.
- thinkingVerdict: "on-track", "partly" or "off-track" for the user's thinking; "none" if they shared none.
- hint: the hint itself, in Markdown, at the requested level.

Be brief and concrete. Call emit_listen_hint exactly once.`;

// Strict (exactSchema): all required, no extras. The free text, hint, is last —
// the leak sink (see ToolSpec.leakSink).
export const EMIT_LISTEN_HINT_TOOL: ToolSpec = {
  name: 'emit_listen_hint',
  description: 'Emit the hint at the requested help level, plus the pattern classification.',
  exactSchema: true,
  leakSink: 'hint',
  schema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', enum: [...TOPICS], description: 'Main pattern of the problem.' },
      thinkingVerdict: { type: 'string', enum: ['none', 'on-track', 'partly', 'off-track'] },
      hint: { type: 'string', description: 'The hint at the requested level, Markdown.' },
    },
    required: ['pattern', 'thinkingVerdict', 'hint'],
    additionalProperties: false,
  },
};

export type ThinkingVerdict = 'none' | 'on-track' | 'partly' | 'off-track';

export interface ListenHintInput {
  level: number;
  transcript: string;
  thinking?: string;
  pick?: string | null;
  prior?: string[];
  /**
   * Follow-up variants on this problem, oldest first ("what if it's sorted?").
   * The hint addresses the NEWEST, in the context of the original. Absent or
   * empty = the message is byte-identical to before cards existed.
   */
  variants?: string[];
  /** Display name of the user's codegrind language ("Python"). */
  languageName: string;
  /** Markdown fence tag for it ("python"). */
  fence: string;
}

const MAX_TRANSCRIPT = 6000;
const MAX_THINKING = 3000;

/** The message as the model reads it. Pure; exported for tests and the fixture. */
export function renderListenHintInput(i: ListenHintInput): string {
  const lv = Math.max(1, clampLevel(i.level));
  const meta = LISTEN_LEVELS[lv];
  const prior = (i.prior ?? []).map((p) => p.trim()).filter(Boolean).slice(-4);
  const lines = [
    `Help level: ${lv} (${meta.label})`,
    `Language: ${i.languageName} (fence tag: ${i.fence})`,
    '',
    'Problem (as heard or typed; speech-to-text may garble words):',
    i.transcript.trim().slice(0, MAX_TRANSCRIPT) || '(empty)',
  ];
  const variants = (i.variants ?? []).map((v) => v.trim()).filter(Boolean).slice(-6);
  if (variants.length) {
    lines.push('', 'Follow-up variants, oldest first. Give the hint for the LAST one, in the context of the original problem:');
    variants.forEach((v, n) => lines.push(`${n + 1}. ${v.slice(0, 300)}${n === variants.length - 1 ? ' (current)' : ''}`));
  }
  const thinking = (i.thinking ?? '').trim().slice(0, MAX_THINKING);
  lines.push('', `User's thinking: ${thinking || '(none)'}`);
  if (i.pick) lines.push(`User's own pattern guess: ${i.pick}`);
  if (prior.length) {
    lines.push('', 'Hints already shown (do not repeat):');
    prior.forEach((p, n) => lines.push(`${n + 1}. ${p.slice(0, 1200)}`));
  }
  return lines.join('\n');
}

export interface ListenHintResult {
  pattern: Topic | null;
  thinkingVerdict: ThinkingVerdict;
  hint: string;
  level: ListenLevel;
}

const VERDICTS: readonly ThinkingVerdict[] = ['none', 'on-track', 'partly', 'off-track'];

/** Whatever the model sent → a well-formed result. Never throws. */
export function coerceListenHint(raw: unknown, level: number): ListenHintResult {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const hint = typeof o.hint === 'string' ? cutToolCallFraming(o.hint).trim().slice(0, 6000) : '';
  return {
    pattern: isListenTopic(o.pattern) ? o.pattern : null,
    thinkingVerdict: VERDICTS.includes(o.thinkingVerdict as ThinkingVerdict) ? (o.thinkingVerdict as ThinkingVerdict) : 'none',
    hint,
    level: clampLevel(level),
  };
}

export async function runListenHint(input: ListenHintInput): Promise<{ result: ListenHintResult; meta: CallMeta }> {
  const call = await structured({
    role: 'small',
    // Levels 1-4 are a few sentences; level 5 carries a code skeleton. 1200
    // is headroom for that without letting a ramble run long.
    maxTokens: 1200,
    // Off: a hint at a fixed level is a read of the statement, not a puzzle.
    thinking: 'off',
    system: LISTEN_HINT_SYSTEM,
    tool: EMIT_LISTEN_HINT_TOOL,
    messages: [{ role: 'user', content: renderListenHintInput(input) }],
  });
  return { result: coerceListenHint(call.input, input.level), meta: call.meta };
}
