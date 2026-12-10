import { describe, expect, it } from 'vitest';
import { mentionsPatternName } from './pattern-leak';
import {
  assembleExtract,
  gateExtractedConstraint,
  gateExtractedStatement,
  gateExtractedTitle,
  isSameProblem,
  overlap,
  tailSince,
} from './listen-extract';

describe('leak gate on extracted text', () => {
  it('drops a sentence naming the technique, keeps the problem', () => {
    const out = gateExtractedStatement(
      'Given a sorted array and a target, return two indices whose values sum to the target. This is a classic two-pointer problem.'
    );
    expect(out).toBe('Given a sorted array and a target, return two indices whose values sum to the target.');
    expect(mentionsPatternName(out)).toBe(false);
  });

  it('leaves a clean statement alone and falls back to directive-only stripping for a statement ABOUT a structure', () => {
    expect(gateExtractedStatement('Merge all overlapping intervals.')).toBe('Merge all overlapping intervals.');
    expect(gateExtractedStatement('Design a hash map with put, get and remove.')).toBe('Design a hash map with put, get and remove.');
  });

  it('titles lose technique suffixes; a title that is only a technique comes from the statement', () => {
    expect(gateExtractedTitle('Two Sum (hash map)', 'Given nums…')).toBe('Two Sum');
    expect(gateExtractedTitle('Sliding window', 'Find the longest substring without repeats in s')).toBe('Find the longest substring without repeats');
    expect(gateExtractedTitle('Merge Intervals', 'x')).toBe('Merge Intervals');
  });

  it('constraints: kept when clean, cut when they name a technique', () => {
    expect(gateExtractedConstraint('What if the input is already sorted?')).toBe('What if the input is already sorted?');
    expect(gateExtractedConstraint('Can you do it with two pointers?')).toBe('');
  });
});

describe('matching', () => {
  it('same title or mostly the same statement', () => {
    expect(isSameProblem({ title: 'Two Sum', statement: 'a' }, { title: 'two sum!', statement: 'b' })).toBe(true);
    const a = 'Given an array of integers nums and an integer target, return indices of the two numbers that add up to target.';
    const b = 'Given integers nums and a target integer, return the indices of two numbers adding up to target.';
    expect(overlap(a, b)).toBeGreaterThanOrEqual(0.5);
    expect(isSameProblem({ title: '', statement: a }, { title: '', statement: b })).toBe(true);
    expect(isSameProblem({ title: '', statement: a }, { title: '', statement: 'Merge all overlapping intervals in a list.' })).toBe(false);
  });
});

describe('tailSince', () => {
  it('returns the original text of the new words', () => {
    expect(tailSince('', 'Hello there.')).toBe('Hello there.');
    expect(tailSince('two sum is done', 'Two sum is done. Next: merge intervals!')).toBe('Next: merge intervals!');
    expect(tailSince('a b c', 'a b c')).toBe('');
    expect(tailSince('a b c', 'a x c')).toBe('x c');
  });
});

describe('assembleExtract', () => {
  const cards = [{ id: 'c1', title: 'Two Sum', statement: 'Given an array of integers and a target, return indices of the two numbers that add up to the target.' }];

  it('routes P-refs to new problems, card ids to follow-ups, and gates names out', () => {
    const out = assembleExtract(
      {
        problems: [{ title: 'Merge Intervals (sorting)', statement: 'Given a list of intervals, merge all overlapping intervals. Use a sweep line.' }],
        followUps: [
          { card: 'P1', constraint: 'What if the input is already sorted?' },
          { card: 'c1', constraint: 'What if the array is sorted?' },
          { card: 'c1', constraint: 'what if the array is sorted?' },
        ],
      },
      cards
    );
    expect(out.outcome).toBe('found');
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0].variants).toEqual(['What if the input is already sorted?']);
    expect(mentionsPatternName(out.problems[0].statement + ' ' + out.problems[0].title)).toBe(false);
    expect(out.followUps).toEqual([{ cardId: 'c1', constraint: 'What if the array is sorted?' }]);
  });

  it('a repeat of an existing card is dropped and its constraint goes to that card', () => {
    const out = assembleExtract(
      { problems: [{ title: 'Two Sum', statement: 'Return indices of two numbers adding to target.' }], followUps: [{ card: 'P1', constraint: 'Now with duplicates.' }] },
      cards
    );
    expect(out.problems).toEqual([]);
    expect(out.followUps).toEqual([{ cardId: 'c1', constraint: 'Now with duplicates.' }]);
  });

  it('unknown refs fall to the last new problem, else the newest card; nothing → no_problem', () => {
    const a = assembleExtract({ problems: [], followUps: [{ card: 'zz', constraint: 'In O(1) space.' }] }, cards);
    expect(a.followUps).toEqual([{ cardId: 'c1', constraint: 'In O(1) space.' }]);
    expect(assembleExtract({ problems: [], followUps: [{ card: 'zz', constraint: 'x' }] }, []).outcome).toBe('no_problem');
    expect(assembleExtract({ problems: [], followUps: [] }, cards)).toEqual({ outcome: 'no_problem', problems: [], followUps: [] });
  });
});
