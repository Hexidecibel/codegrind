// =============================================================================
// listen-extract — problems out of a messy transcript (Listen, cards Phase 2)
// =============================================================================
// Real input is messy: a friend playing interviewer, a mock-interview video, a
// list read aloud. One small model call (llm.listen-extract.ts) turns a raw
// chunk into zero or more CLEAN problem statements plus follow-up constraints
// ("what if it's sorted?") attributed to a card. This module is everything
// around that call that needs no I/O:
//
//   gateExtracted*   the pattern-leak backstop. Extraction only CLEANS the
//                    statement; a sentence that names a technique ("this is a
//                    classic two-pointer one") is dropped, the title loses any
//                    technique suffix.
//   isSameProblem    near-duplicate test, so the topic watch does not suggest
//                    the card you are already on.
//   tailSince        the original text of the new words since the last check.
//   TOPIC_WATCH      the live topic-change guards (own, stricter numbers than
//                    the live coach; same engine, live-coach.ts).
//
// Pure, no I/O.

import { mentionsPatternName, stripPatternLeaks, stripPatternNames, stripTitleLeak } from './pattern-leak.js';

/** Live (topic-watch) extraction calls allowed per session; manual ones are not capped. */
export const LISTEN_EXTRACT_LIVE_CAP = 6;

/**
 * The topic watch: an extraction call on NEW problem-stream speech while the
 * live coach is on. Longer pause than the coach (a problem is read in longer
 * runs), a 30s gap, and 25 new words: a new problem is a paragraph, not a
 * sentence. Silence is the live coach's job, so its own clock is effectively off.
 */
export const TOPIC_WATCH_DEFAULTS = {
  pauseMs: 4000,
  minGapMs: 30_000,
  minNewWords: 25,
  cap: LISTEN_EXTRACT_LIVE_CAP,
  silenceStopMs: 24 * 3600_000,
} as const;

export const MAX_EXTRACT_TRANSCRIPT = 6000;
export const MAX_PROBLEMS = 4;
export const MAX_FOLLOW_UPS = 4;
export const MAX_VARIANTS = 6;

// -----------------------------------------------------------------------------
// Wire types
// -----------------------------------------------------------------------------

/** A card the extraction may attribute follow-ups to. */
export interface ExtractCardRef {
  id: string;
  title: string;
  statement: string;
}

export interface ListenExtractRequest {
  sessionId?: string | null;
  /** The raw chunk: everything heard, or (topic watch) only the new part. */
  transcript: string;
  /** Cards that already exist, so a follow-up can name one and a repeat is skipped. */
  cards?: ExtractCardRef[];
  /** Sent by the topic watch, not a click: counted against LISTEN_EXTRACT_LIVE_CAP. */
  live?: boolean;
}

export interface ExtractedProblem {
  title: string;
  statement: string;
  /** Follow-up constraints that belong to THIS new problem (said in the same chunk). */
  variants: string[];
}

export interface ExtractedFollowUp {
  /** An existing card's id. */
  cardId: string;
  constraint: string;
}

export interface ListenExtractResponse {
  sessionId: string;
  outcome: 'found' | 'no_problem';
  problems: ExtractedProblem[];
  followUps: ExtractedFollowUp[];
  costUsd: number | null;
  sessionCostUsd: number;
  extractCalls: number;
  extractLiveCalls: number;
}

// -----------------------------------------------------------------------------
// Leak gate
// -----------------------------------------------------------------------------

const firstWords = (s: string, n: number) => s.split(/\s+/).filter(Boolean).slice(0, n).join(' ');

/**
 * A statement, leak-free. Every sentence that names a technique goes; when
 * that leaves nothing (a statement genuinely ABOUT a structure: "design a hash
 * map"), only directive text is cut (pattern-leak's stripPatternLeaks).
 */
export function gateExtractedStatement(text: string): string {
  const clean = (text ?? '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  if (!mentionsPatternName(clean)) return clean;
  return stripPatternNames(clean) || stripPatternLeaks(clean).trim();
}

/** A title, leak-free: technique suffixes/asides cut; still naming one → from the statement. */
export function gateExtractedTitle(title: string, statement: string): string {
  let t = stripTitleLeak((title ?? '').trim()).slice(0, 80);
  if (mentionsPatternName(t)) t = stripPatternNames(t);
  if (!t || mentionsPatternName(t)) t = firstWords(statement, 6);
  return t.slice(0, 80);
}

/** A follow-up constraint, leak-free; '' = drop it. */
export function gateExtractedConstraint(text: string): string {
  const clean = (text ?? '').trim().slice(0, 300);
  return mentionsPatternName(clean) ? stripPatternNames(clean) : clean;
}

// -----------------------------------------------------------------------------
// Matching and chunking
// -----------------------------------------------------------------------------

const STOP = new Set(
  'a an the of to in on and or is are be you your given return find for with that this it its as by an each all from into we i if what'.split(' ')
);
const contentWords = (s: string) =>
  new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)));

/** Word-set overlap of two texts, 0..1 (Jaccard on content words). */
export function overlap(a: string, b: string): number {
  const A = contentWords(a);
  const B = contentWords(b);
  if (!A.size || !B.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / (A.size + B.size - both);
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Same problem? Same title (normalized), or statements that mostly overlap. */
export function isSameProblem(a: { title: string; statement: string }, b: { title: string; statement: string }): boolean {
  if (a.title && b.title && norm(a.title) === norm(b.title)) return true;
  return overlap(a.statement, b.statement) >= 0.5;
}

/**
 * The original text of `current` past the point where it stops agreeing with
 * `sent` word-wise (same rule as live-coach newWordsSince). Unchanged → ''.
 */
export function tailSince(sent: string, current: string): string {
  const wordRe = /[\p{L}\p{N}']+/gu;
  const a = sent.toLowerCase().match(wordRe) ?? [];
  const b = [...current.matchAll(wordRe)];
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i][0].toLowerCase()) i++;
  if (i >= b.length) return '';
  return current.slice(b[i].index).trim();
}

// -----------------------------------------------------------------------------
// Assembly: the model's raw answer → the wire response's problems/follow-ups
// -----------------------------------------------------------------------------

export interface RawExtractedLike {
  problems: { title: string; statement: string }[];
  followUps: { card: string; constraint: string }[];
}

/**
 * Gate every string and route each follow-up: "P1".."Pn" → that new problem's
 * variants; a known card id → a follow-up for that card; anything else → the
 * last new problem in the chunk if there is one, else the newest known card,
 * else dropped. Problems repeating an existing card are dropped (their
 * constraints then go to that card). Pure.
 */
export function assembleExtract(
  raw: RawExtractedLike,
  cards: ExtractCardRef[]
): { outcome: 'found' | 'no_problem'; problems: ExtractedProblem[]; followUps: ExtractedFollowUp[] } {
  const known = new Set(cards.map((c) => c.id));
  const problems: (ExtractedProblem & { dupOf: string | null })[] = raw.problems.slice(0, MAX_PROBLEMS).map((p) => {
    const statement = gateExtractedStatement(p.statement);
    const title = statement ? gateExtractedTitle(p.title, statement) : '';
    const dup = cards.find((c) => c.statement && isSameProblem({ title, statement }, c));
    return { title, statement, variants: [], dupOf: dup?.id ?? null };
  });
  const followUps: ExtractedFollowUp[] = [];
  const toCard = (cardId: string, constraint: string) => {
    if (followUps.length >= MAX_FOLLOW_UPS) return;
    if (followUps.some((f) => f.cardId === cardId && f.constraint.toLowerCase() === constraint.toLowerCase())) return;
    followUps.push({ cardId, constraint });
  };
  const toProblem = (i: number, constraint: string) => {
    const p = problems[i];
    if (!p || !p.statement) return;
    if (p.dupOf) return toCard(p.dupOf, constraint);
    if (p.variants.length < MAX_VARIANTS && !p.variants.some((v) => v.toLowerCase() === constraint.toLowerCase())) p.variants.push(constraint);
  };
  for (const f of raw.followUps) {
    const constraint = gateExtractedConstraint(f.constraint);
    if (!constraint) continue;
    const ref = f.card.trim();
    const pm = /^p(\d+)$/i.exec(ref);
    if (pm) toProblem(Number(pm[1]) - 1, constraint);
    else if (known.has(ref)) toCard(ref, constraint);
    else if (problems.some((p) => p.statement)) toProblem(problems.map((p) => !!p.statement).lastIndexOf(true), constraint);
    else if (cards.length) toCard(cards[cards.length - 1].id, constraint);
  }
  const kept = problems.filter((p) => p.statement && !p.dupOf).map(({ title, statement, variants }) => ({ title, statement, variants }));
  return { outcome: kept.length || followUps.length ? 'found' : 'no_problem', problems: kept, followUps };
}
