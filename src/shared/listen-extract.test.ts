import { describe, expect, it } from 'vitest';
import { mentionsPatternName } from './pattern-leak';
import {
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
