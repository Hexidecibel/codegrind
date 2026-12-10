import { describe, expect, it } from 'vitest';
import {
  LISTEN_FALLBACK,
  LISTEN_LEVELS,
  canNamePattern,
  clampLevel,
  countsAsWeak,
  gateHint,
  leakTermsFor,
  namedCorrectly,
  nextLevel,
  rungsUpTo,
} from './listen.js';
import { mentionsPatternName, stripPatternNames } from './pattern-leak.js';

describe('listen levels', () => {
  it('has six rungs, 0..5, in order', () => {
    expect(LISTEN_LEVELS.map((l) => l.level)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(LISTEN_LEVELS.map((l) => l.label)).toEqual(['Silent', 'Nudge', 'Clue', 'Pattern', 'Approach', 'Full']);
  });

  it('clamps anything to an integer 0..5', () => {
    expect(clampLevel(-3)).toBe(0);
    expect(clampLevel(9)).toBe(5);
    expect(clampLevel(2.9)).toBe(2);
    expect(clampLevel('4')).toBe(4);
    expect(clampLevel('x')).toBe(0);
    expect(clampLevel(undefined)).toBe(0);
    expect(clampLevel(NaN)).toBe(0);
  });

  it('"one more" climbs exactly one rung and stops at 5', () => {
    expect(nextLevel(0)).toBe(1);
    expect(nextLevel(2)).toBe(3);
    expect(nextLevel(5)).toBe(5);
    expect(nextLevel(99)).toBe(5);
  });

  it('stacks rungs 1..level, none at 0', () => {
    expect(rungsUpTo(0)).toEqual([]);
    expect(rungsUpTo(3)).toEqual([1, 2, 3]);
  });

  it('names the pattern only from level 3, and level >= 3 is the weak signal', () => {
    expect([0, 1, 2, 3, 4, 5].map(canNamePattern)).toEqual([false, false, false, true, true, true]);
    expect([0, 1, 2, 3, 4, 5].map(countsAsWeak)).toEqual([false, false, false, true, true, true]);
  });

  it('knows whether the level-0 pick was right only once classified', () => {
    expect(namedCorrectly('sliding-window', 'sliding-window')).toBe(true);
    expect(namedCorrectly('two-pointer', 'sliding-window')).toBe(false);
    expect(namedCorrectly(null, 'sliding-window')).toBeNull();
    expect(namedCorrectly('two-pointer', null)).toBeNull();
  });
});

describe('the strict name filter', () => {
  it('drops any sentence naming a technique, directive or not', () => {
    const s = 'Think about what you are tracking. A sliding window fits nicely here. What happens when a character repeats?';
    expect(stripPatternNames(s)).toBe('Think about what you are tracking. What happens when a character repeats?');
  });

  it('drops sentences naming an extra term (with s / hyphen variants)', () => {
    expect(stripPatternNames('Keep a window of chars. Then shrink it.', ['window'])).toBe('Then shrink it.');
    expect(mentionsPatternName('Use a prefix-tree here', ['prefix tree'])).toBe(true);
    expect(mentionsPatternName('A dp table helps', ['dp'])).toBe(true);
    expect(mentionsPatternName('Adapt the loop', ['dp'])).toBe(false);
  });

  it('returns empty when nothing survives', () => {
    expect(stripPatternNames('Use a hash map.')).toBe('');
  });
});

describe('gateHint', () => {
  it('passes clean low-level hints through untouched', () => {
    expect(gateHint(1, 'What repeats in the brute force?', 'sliding-window')).toEqual({ text: 'What repeats in the brute force?', filtered: false });
  });

  it('strips pattern names at levels 1-2', () => {
    const g = gateHint(2, 'Notice "without repeating". Keep a window of distinct chars.', 'sliding-window');
    expect(g).toEqual({ text: 'Notice "without repeating".', filtered: true });
  });

  it('falls back to the generic rung text when everything is a leak', () => {
    expect(gateHint(1, 'Use two pointers.', 'two-pointer')).toEqual({ text: LISTEN_FALLBACK[1], filtered: true });
    expect(gateHint(2, 'This is binary search.', 'binary-search')).toEqual({ text: LISTEN_FALLBACK[2], filtered: true });
  });

  it('leaves level 3+ alone — naming it is the point', () => {
    expect(gateHint(3, 'Sliding window: the window holds distinct chars.', 'sliding-window').filtered).toBe(false);
  });

  it('has no extra terms for input-shape topics', () => {
    expect(leakTermsFor('intervals')).toEqual([]);
    expect(leakTermsFor('arrays')).toEqual([]);
    expect(leakTermsFor('bogus')).toEqual([]);
    expect(leakTermsFor('sliding-window')).toContain('window');
  });
});
