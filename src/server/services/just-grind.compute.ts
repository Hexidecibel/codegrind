// =============================================================================
// just-grind.compute — the "Just grind" guided session, as pure functions
// =============================================================================
// One obvious entry point for "what should I be doing now?". A short, fixed
// session decided up front (no LLM call):
//
//   1. a fresh medium from the WEAKEST Grinding pattern
//   2. a fresh medium from a DIFFERENT Grinding pattern
//   3. an easy from the pattern being Learned (when there is one)
//   4. a due review, labelled "Review" (when one is due and reviews are on)
//
// then a "done for today" card that may suggest the mock furthest behind.
// Every problem is no hints + predict first. The pick for each step still goes
// through the scheduler's intents and the bank (bank-first, generate only when
// the slot is empty), so this is a fixed ORDER over the existing machinery, not
// a second scheduler. Wired in routes/session.ts (`mode: 'just'`).

import type { JustGrindStep, Topic } from '../../shared/types.js';
import { grindWeight, grindingTopics, learningTopics, type PickPrefs, type TopicHistory } from '../../shared/pick-prefs.js';

export interface JustTopicView {
  topic: Topic;
  /** 0..1 tier score (curriculum.masteryScore). */
  mastery: number;
  lastSeenAt: string | null;
}

/**
 * The two Grinding patterns for steps 1-2: weakest first, where "weak" is the
 * tier score minus the player's own weighting ("next" patterns and shaky ones
 * count as weaker). Patterns practised in the last day go to the back, so two
 * days in a row do not open on the same pattern. Always distinct.
 */
export function pickJustGrindTopics(
  views: readonly JustTopicView[],
  prefs: PickPrefs,
  seenRecently: ReadonlySet<Topic>,
  history: Map<Topic, TopicHistory> = new Map(),
  count = 2
): Topic[] {
  const pool = new Set(grindingTopics(prefs));
  const byTopic = new Map(views.map((v) => [v.topic, v]));
  const ranked = [...pool].sort((a, b) => {
    const ra = seenRecently.has(a) ? 1 : 0;
    const rb = seenRecently.has(b) ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const wa = (byTopic.get(a)?.mastery ?? 0) - grindWeight(a, history.get(a));
    const wb = (byTopic.get(b)?.mastery ?? 0) - grindWeight(b, history.get(b));
    if (wa !== wb) return wa - wb;
    const la = byTopic.get(a)?.lastSeenAt ?? '';
    const lb = byTopic.get(b)?.lastSeenAt ?? '';
    return la < lb ? -1 : la > lb ? 1 : 0;
  });
  return ranked.slice(0, count);
}

/** Which Learning pattern gets today's easy: rotates by day when two are being learned. */
export function justLearningTopic(prefs: PickPrefs, dayIndex: number): Topic | null {
  const l = learningTopics(prefs);
  return l.length ? l[Math.abs(dayIndex) % l.length] : null;
}

/** The fixed step list for a session. */
export function planJustGrind(grind: readonly Topic[], learning: Topic | null, hasReview: boolean): JustGrindStep[] {
  const steps: JustGrindStep[] = grind.map((topic) => ({ kind: 'grind' as const, topic }));
  if (learning) steps.push({ kind: 'learn', topic: learning });
  if (hasReview) steps.push({ kind: 'review', topic: null });
  return steps;
}

export interface MockAreaLike {
  id: string;
  label: string;
  verdict: string;
  evidence: string;
}

const MOCK_AREA_TO_KIND: Record<string, string> = {
  behavioral: 'behavioral',
  coding: 'coding',
  'system-design': 'system-design',
};
const TIE_ORDER = ['behavioral', 'coding', 'system-design'];

/**
 * The mock to suggest at the end, or null: only when a mock area is a gap
 * (not-enough / not-yet), the one with the fewest mocks done ("0 of 3" before
 * "2 of 3"); ties go behavioral, coding, system design.
 */
export function pickMockSuggestion(
  areas: readonly MockAreaLike[]
): { kind: string; label: string; evidence: string; href: string } | null {
  const gaps = areas.filter((a) => MOCK_AREA_TO_KIND[a.id] && (a.verdict === 'not-enough' || a.verdict === 'not-yet'));
  if (!gaps.length) return null;
  const done = (a: MockAreaLike) => {
    const m = /(\d+)\s+of\s+(\d+)/.exec(a.evidence);
    return m ? Number(m[1]) : 0;
  };
  const best = [...gaps].sort(
    (a, b) => done(a) - done(b) || TIE_ORDER.indexOf(a.id) - TIE_ORDER.indexOf(b.id)
  )[0];
  const kind = MOCK_AREA_TO_KIND[best.id];
  const word = best.label.replace(/\s*mock$/i, '');
  return { kind, label: `${word} mock: ${best.evidence.replace(/\s*mocks?$/, '')}`, evidence: best.evidence, href: `/mock?kind=${kind}` };
}
