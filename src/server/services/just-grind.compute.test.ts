// just-grind.compute — the fixed "Just grind" session, as pure functions.
import { describe, it, expect } from 'vitest';
import { DEFAULT_PICK_PREFS, type PickPrefs } from '../../shared/pick-prefs.js';
import type { Topic } from '../../shared/types.js';
import { justLearningTopic, pickJustGrindTopics, pickMockSuggestion, planJustGrind } from './just-grind.compute.js';

const learning = (...t: Topic[]): PickPrefs => ({
  ...DEFAULT_PICK_PREFS,
  patterns: { ...DEFAULT_PICK_PREFS.patterns, ...Object.fromEntries(t.map((x) => [x, 'learning'])) },
});

describe('pickJustGrindTopics', () => {
  const views = [
    { topic: 'arrays' as Topic, mastery: 0.9, lastSeenAt: '2026-12-01' },
    { topic: 'stack' as Topic, mastery: 0.3, lastSeenAt: '2026-12-01' },
    { topic: 'two-pointer' as Topic, mastery: 0.2, lastSeenAt: '2026-12-01' },
    { topic: 'graphs' as Topic, mastery: 0, lastSeenAt: null },
  ];

  it('two distinct Grinding patterns, weakest first; never a Later one', () => {
    const got = pickJustGrindTopics(views, DEFAULT_PICK_PREFS, new Set());
    expect(got).toHaveLength(2);
    expect(new Set(got).size).toBe(2);
    expect(got).not.toContain('graphs'); // Later
    expect(got).not.toContain('arrays'); // strongest
  });

  it('patterns practised in the last day go to the back', () => {
    const allSeen = new Set<Topic>(['hashing', 'sliding-window', 'binary-search', 'trees', 'bfs-dfs', 'heap', 'intervals', 'two-pointer']);
    const got = pickJustGrindTopics(views, DEFAULT_PICK_PREFS, allSeen);
    expect(got.sort()).toEqual(['arrays', 'stack']);
  });
});

describe('planJustGrind / justLearningTopic', () => {
  it('2 grind + 1 learn + review, in that order', () => {
    expect(planJustGrind(['stack', 'trees'], 'graphs', true)).toEqual([
      { kind: 'grind', topic: 'stack' },
      { kind: 'grind', topic: 'trees' },
      { kind: 'learn', topic: 'graphs' },
      { kind: 'review', topic: null },
    ]);
    expect(planJustGrind(['stack', 'trees'], null, false)).toHaveLength(2);
  });

  it('nothing being learned → no learn step; two → rotates by day', () => {
    expect(justLearningTopic(DEFAULT_PICK_PREFS, 0)).toBeNull();
    const two = learning('graphs', 'backtracking');
    expect(new Set([justLearningTopic(two, 0), justLearningTopic(two, 1)])).toEqual(new Set(['graphs', 'backtracking']));
  });
});

describe('pickMockSuggestion', () => {
  const area = (id: string, label: string, verdict: string, evidence: string) => ({ id, label, verdict, evidence });

  it('the mock furthest behind; ties go behavioral first', () => {
    const got = pickMockSuggestion([
      area('algos', 'Algorithms', 'not-yet', '8 unseen mediums'),
      area('system-design', 'System design', 'not-enough', '2 of 3 mocks'),
      area('behavioral', 'Behavioral', 'not-enough', '0 of 3 mocks'),
      area('coding', 'Coding', 'not-enough', '0 of 3 mocks'),
    ]);
    expect(got?.kind).toBe('behavioral');
    expect(got?.label).toBe('Behavioral mock: 0 of 3');
    expect(got?.href).toBe('/mock?kind=behavioral');
  });

  it('nothing behind → no suggestion', () => {
    expect(pickMockSuggestion([area('behavioral', 'Behavioral', 'ready', '3 of 3 mocks')])).toBeNull();
  });
});
