// =============================================================================
// listen — the Listen drill, as both sides see it
// =============================================================================
// PRACTICE, out loud. You read (or say) a problem, the mic or the keyboard
// turns it into text, and you choose up front how much help you want — from
// none at all to a full skeleton. "One more" climbs exactly one rung; hints
// stack like the hint ladder, and a lower rung never sees a higher rung's
// content.
//
//   0 Silent    no AI. You name the pattern + an approach; Reveal shows the
//               cached primer for your pick ($0).
//   1 Nudge     one Socratic question, no pattern names.
//   2 Clue      points at the signal words / constraints, no pattern names.
//   3 Pattern   names it and says why it fits.
//   4 Approach  step plan + target time/space.
//   5 Full      code skeleton + walkthrough, in your codegrind language.
//
// Levels 1-2 go through stripPatternNames (pattern-leak.ts) server-side: the
// model is told not to name the pattern, and the filter is the backstop.
//
// Footprint: its own table (listen_sessions) and one weak signal — a session
// that needed level >= 3 adds its topic to today's miss topics (see
// today.compute missTopicsToday). It never writes attempts, skill_state, tier
// credit or review_queue: there is no bank problem to credit.
//
// Pure, no I/O.

import { mentionsPatternName, stripPatternNames } from './pattern-leak.js';
import { TOPICS, type Topic } from './types.js';

export const LISTEN_MAX_LEVEL = 5;
/** Live-coach calls allowed per problem CARD (client guard + server backstop). */
export const LISTEN_LIVE_CAP = 15;
export type ListenLevel = 0 | 1 | 2 | 3 | 4 | 5;

export interface ListenLevelMeta {
  level: ListenLevel;
  label: string;
  blurb: string;
}

export const LISTEN_LEVELS: readonly ListenLevelMeta[] = [
  { level: 0, label: 'Silent', blurb: 'No AI. Name the pattern yourself; Reveal shows the primer for free.' },
  { level: 1, label: 'Nudge', blurb: 'One Socratic question. No pattern names.' },
  { level: 2, label: 'Clue', blurb: 'Points at the signal words and constraints. No pattern names.' },
  { level: 3, label: 'Pattern', blurb: 'Names the pattern and why it fits.' },
  { level: 4, label: 'Approach', blurb: 'Step plan plus target time and space.' },
  { level: 5, label: 'Full', blurb: 'Code skeleton plus walkthrough in your language.' },
];

/** Anything → a level 0..5 (integer). Junk → 0. */
export function clampLevel(x: unknown): ListenLevel {
  const n = typeof x === 'number' ? x : typeof x === 'string' ? Number(x) : NaN;
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(LISTEN_MAX_LEVEL, Math.trunc(n))) as ListenLevel;
}

/** "One more": exactly one rung up, never past 5. */
export function nextLevel(level: number): ListenLevel {
  return clampLevel(clampLevel(level) + 1);
}

/** The rungs a hint request at `level` may show (1..level). 0 = none (no AI). */
export function rungsUpTo(level: number): ListenLevel[] {
  const top = clampLevel(level);
  return Array.from({ length: top }, (_, i) => (i + 1) as ListenLevel);
}

/** May a hint at this level name the pattern? */
export const canNamePattern = (level: number): boolean => clampLevel(level) >= 3;

/** Needing this much help is a weak signal on the topic (pattern history). */
export const countsAsWeak = (maxLevel: number): boolean => clampLevel(maxLevel) >= 3;

export const isListenTopic = (x: unknown): x is Topic => typeof x === 'string' && (TOPICS as readonly string[]).includes(x);

/**
 * Was the level-0 pick right? Only knowable once a hint call has classified
 * the problem; null until then (or when no pick was made).
 */
export function namedCorrectly(pick: string | null | undefined, identified: string | null | undefined): boolean | null {
  if (!pick || !identified) return null;
  return pick === identified;
}

/**
 * Words that name a topic beyond pattern-leak's TECHNIQUE list. Topics that
 * describe the INPUT (arrays, trees, graphs, intervals, …) get none: the
 * statement itself says "intervals", so a clue may too.
 */
const LEAK_TERMS: Partial<Record<Topic, readonly string[]>> = {
  'two-pointer': ['two pointer', 'two pointers'],
  'sliding-window': ['window'],
  'binary-search': ['binary search', 'bisect'],
  stack: ['stack'],
  'dynamic-programming': ['dp', 'memo', 'tabulation', 'recurrence'],
  heap: ['heap'],
  trie: ['trie', 'prefix tree'],
  'bfs-dfs': ['bfs', 'dfs'],
  backtracking: ['backtrack'],
  greedy: ['greedy'],
  hashing: ['hash'],
  'bit-manipulation': ['xor', 'bitmask'],
};

export function leakTermsFor(topic: string | null | undefined): readonly string[] {
  return topic && isListenTopic(topic) ? LEAK_TERMS[topic] ?? [] : [];
}

/** What a level-1/2 hint becomes when the filter leaves nothing. */
export const LISTEN_FALLBACK: Record<1 | 2, string> = {
  1: 'What does the brute force cost here, and which part of it repeats work you have already done?',
  2: 'Re-read the constraints and the exact thing being returned: the input size and the shape of the answer narrow the options a lot.',
};

/**
 * The leak gate. Levels 1-2: every sentence that names a technique or the
 * identified topic goes; empty → the level's generic fallback. Levels >= 3
 * pass through untouched.
 */
export function gateHint(level: number, text: string, topic: string | null | undefined): { text: string; filtered: boolean } {
  const lv = clampLevel(level);
  const clean = (text ?? '').trim();
  if (lv >= 3 || lv === 0) return { text: clean, filtered: false };
  const terms = leakTermsFor(topic);
  if (!mentionsPatternName(clean, terms)) return { text: clean, filtered: false };
  const stripped = stripPatternNames(clean, terms);
  return { text: stripped || LISTEN_FALLBACK[lv as 1 | 2], filtered: true };
}

// -----------------------------------------------------------------------------
// Wire types
// -----------------------------------------------------------------------------

export interface ListenHintRequest {
  sessionId?: string | null;
  /** The problem card this hint is for (c1, c2 …). Absent = c1 (one-problem sessions). */
  cardId?: string | null;
  /** The card's title, if it has one (for the log). */
  title?: string;
  /** The problem: the card's clean statement, else what was heard / typed. */
  transcript: string;
  /** Follow-up variants on the card, oldest first; the hint addresses the newest. */
  variants?: string[];
  /** Optional "my thinking" — the hint confirms or redirects it. */
  thinking?: string;
  level: number;
  /** The level-0 pick, if the user made one. */
  pick?: string | null;
  /** Hints already shown this session (lower rungs), so they aren't repeated. */
  prior?: string[];
  /** Phase 2: sent by the live coach rather than a click. Counted, never escalates. */
  live?: boolean;
}

export interface ListenHintResponse {
  sessionId: string;
  cardId: string;
  level: ListenLevel;
  text: string;
  /** Only at level >= 3. */
  pattern: Topic | null;
  /** Did the level-1/2 filter cut anything? */
  filtered: boolean;
  costUsd: number | null;
  /** The session's running total (all calls). */
  sessionCostUsd: number;
  /** This card's hint calls. */
  hintCalls: number;
  /** Live-coach calls so far on THIS card (of LISTEN_LIVE_CAP). */
  liveCalls: number;
}

export interface ListenRevealRequest {
  sessionId?: string | null;
  cardId?: string | null;
  title?: string;
  transcript: string;
  pick: string;
  approach?: string;
}

export interface ListenRevealResponse {
  sessionId: string;
  cardId: string;
  pick: Topic;
  primer: {
    cues: string[];
    skeleton: string;
    pitfalls: string[];
    example: { title: string; insight: string };
  } | null;
  language: string;
}

export interface ListenSessionRow {
  id: string;
  transcript: string;
  pick: Topic | null;
  identifiedPattern: Topic | null;
  maxLevel: ListenLevel;
  namedCorrectly: boolean | null;
  hintCalls: number;
  costUsd: number;
  /** Problem cards in the session (v6; pre-v6 sessions have one). */
  cardCount: number;
  createdAt: string;
}
