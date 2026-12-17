// pick-prefs — the player's filter: difficulties, pattern states, reviews.
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PICK_PREFS,
  allIn,
  clampDifficulty,
  describePickPrefs,
  difficultyFor,
  grindWeight,
  grindingTopics,
  mergePickPrefs,
  normalizePickPrefs,
  readyToGraduate,
  suggestNextToLearn,
  validateMergedPickPrefs,
  validatePickPrefs,
  type PickPrefs,
} from './pick-prefs.js';

const prefs = (p: Partial<PickPrefs>): PickPrefs => ({ ...DEFAULT_PICK_PREFS, ...p });

describe('the seed (self-assessment)', () => {
  it('grinds core + next, learns nothing, parks the rest; DP and bit are Later', () => {
    const p = DEFAULT_PICK_PREFS.patterns;
    for (const t of ['arrays', 'hashing', 'two-pointer', 'sliding-window', 'stack', 'binary-search', 'trees', 'bfs-dfs', 'heap', 'intervals'] as const) {
      expect(p[t]).toBe('grinding');
    }
    expect(Object.values(p).filter((s) => s === 'learning')).toEqual([]);
    expect(p['dynamic-programming']).toBe('later');
    expect(p['bit-manipulation']).toBe('later');
    expect(p.graphs).toBe('later');
  });

  it('suggests graphs first, then backtracking; DP/bit only once nothing else is left', () => {
    const p = { ...DEFAULT_PICK_PREFS.patterns };
    expect(suggestNextToLearn(p)).toBe('graphs');
    p.graphs = 'learning';
    expect(suggestNextToLearn(p)).toBe('backtracking');
    const onlyHard = { ...allIn('grinding'), 'dynamic-programming': 'later' as const };
    expect(suggestNextToLearn(onlyHard)).toBe('dynamic-programming');
    expect(suggestNextToLearn(allIn('grinding'))).toBeNull();
  });

  it('weights "next" patterns and shaky ones up', () => {
    expect(grindWeight('arrays')).toBe(0);
    expect(grindWeight('trees')).toBeGreaterThan(0);
    expect(grindWeight('stack', { tried: 5, firstTryPassed: 1 })).toBeGreaterThan(0);
    expect(grindWeight('stack', { tried: 5, firstTryPassed: 4 })).toBe(0);
    expect(grindWeight('stack', { tried: 2, firstTryPassed: 0 })).toBe(0); // too little data
  });
});

describe('validate / merge / normalize', () => {
  it('rejects bad shapes', () => {
    expect(validatePickPrefs(null)).toMatch(/object/);
    expect(validatePickPrefs({ difficulties: [] })).toMatch(/at least one/);
    expect(validatePickPrefs({ difficulties: ['medium', 'nope'] })).toMatch(/difficulties/);
    expect(validatePickPrefs({ patterns: { dp: 'later' } })).toMatch(/unknown pattern/);
    expect(validatePickPrefs({ patterns: { graphs: 'maybe' } })).toMatch(/graphs/);
    expect(validatePickPrefs({ includeReviews: 'yes' })).toMatch(/includeReviews/);
    expect(validatePickPrefs({ extra: 1 })).toMatch(/unknown field/);
    expect(validatePickPrefs({ difficulties: ['medium'], patterns: { graphs: 'learning' }, includeReviews: false })).toBeNull();
  });

  it('a merged value needs one Grinding pattern and at most two Learning', () => {
    expect(validateMergedPickPrefs(mergePickPrefs({ patterns: allIn('later') }, DEFAULT_PICK_PREFS))).toMatch(/Grinding/);
    const three = mergePickPrefs({ patterns: { graphs: 'learning', backtracking: 'learning', trie: 'learning' } }, DEFAULT_PICK_PREFS);
    expect(validateMergedPickPrefs(three)).toMatch(/at most 2/);
    const two = mergePickPrefs({ patterns: { graphs: 'learning', backtracking: 'learning' } }, DEFAULT_PICK_PREFS);
    expect(validateMergedPickPrefs(two)).toBeNull();
  });

  it('merge is partial: only the named fields change', () => {
    const m = mergePickPrefs({ difficulties: ['medium'] }, DEFAULT_PICK_PREFS);
    expect(m.difficulties).toEqual(['medium']);
    expect(m.patterns).toEqual(DEFAULT_PICK_PREFS.patterns);
    expect(m.includeReviews).toBe(true);
  });

  it('normalize repairs whatever was stored, never throws', () => {
    expect(normalizePickPrefs(undefined)).toEqual(DEFAULT_PICK_PREFS);
    expect(normalizePickPrefs('garbage')).toEqual(DEFAULT_PICK_PREFS);
    const n = normalizePickPrefs({ difficulties: [], patterns: allIn('later') });
    expect(n.difficulties).toEqual(['easy', 'medium', 'hard']);
    expect(grindingTopics(n).length).toBeGreaterThan(0);
    const l = normalizePickPrefs({ patterns: { graphs: 'learning', backtracking: 'learning', trie: 'learning' } });
    expect(Object.values(l.patterns).filter((s) => s === 'learning')).toHaveLength(2);
  });
});

describe('difficulty filter', () => {
  it('clamps to the nearest allowed difficulty, ties go up', () => {
    const medOnly = prefs({ difficulties: ['medium'] });
    expect(clampDifficulty(medOnly, 'easy')).toBe('medium');
    expect(clampDifficulty(medOnly, 'hard')).toBe('medium');
    const easyHard = prefs({ difficulties: ['easy', 'hard'] });
    expect(clampDifficulty(easyHard, 'medium')).toBe('hard');
    expect(clampDifficulty(easyHard, 'easy')).toBe('easy');
  });

  it('a Learning pattern is always served easy, whatever the filter', () => {
    const p = prefs({ difficulties: ['medium'], patterns: { ...DEFAULT_PICK_PREFS.patterns, graphs: 'learning' } });
    expect(difficultyFor(p, 'graphs', 'hard')).toBe('easy');
    expect(difficultyFor(p, 'arrays', 'easy')).toBe('medium');
  });

  it('describes itself in one line', () => {
    const p = prefs({ difficulties: ['medium'], includeReviews: false, patterns: { ...DEFAULT_PICK_PREFS.patterns, graphs: 'learning' } });
    expect(describePickPrefs(p)).toBe('Mediums only · grinding 10 · learning graphs · 7 later · fresh only');
  });
});

describe('"Ready to grind this one?"', () => {
  it('3 of the last 4 first tries', () => {
    expect(readyToGraduate([true, true])).toBe(false);
    expect(readyToGraduate([true, true, true])).toBe(true);
    expect(readyToGraduate([true, false, true, true])).toBe(true);
    expect(readyToGraduate([true, true, true, false, false, true])).toBe(false); // only the last 4 count
  });
});
