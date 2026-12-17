// =============================================================================
// pick filters — the player's prefs are respected on every pick
// =============================================================================
// No repeats (an attempted problem is never re-served fresh), reviews only when
// labelled and allowed, difficulty filter + pattern states applied, weakness
// weighting capped, and never the same pattern back-to-back. Real db.ts against
// a throwaway DATA_DIR; model and sandbox are stubs that must not run.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Difficulty, Topic } from '../../shared/types.js';
import { DEFAULT_PICK_PREFS, allIn, type PickPrefs } from '../../shared/pick-prefs.js';

const TEST_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'codegrind-pickfilter-test-'));
if (!TEST_DATA_DIR.startsWith(tmpdir())) throw new Error('refusing to run outside tmpdir');
process.env.DATA_DIR = TEST_DATA_DIR;

vi.mock('./llm.service.js', () => ({
  generateProblem: vi.fn(async () => {
    throw new Error('generation must not be reached');
  }),
}));
vi.mock('./llm.examples.js', () => ({ rewriteExampleExplanation: vi.fn() }));
vi.mock('./sandbox.service.js', () => ({ runTests: vi.fn() }));

const db = await import('./db.js');
const scheduler = await import('./scheduler.service.js');

let seq = 0;
function bank(topic: Topic, difficulty: Difficulty = 'easy', used = false): string {
  const id = `p-${topic}-${difficulty}-${seq++}`;
  db.insertProblem({
    id,
    language: 'javascript',
    title: `P ${id}`,
    prompt: 'Do the thing.',
    examples: [],
    constraints: [],
    difficulty,
    topic,
    pattern: 'p',
    starterCode: 'function f() {}',
    functionName: 'f',
    sampleTests: [{ name: 's', args: [1], expected: 1 }],
    hiddenTests: [{ name: 'h', args: [1], expected: 1 }],
    referenceSolution: 'function f(x){ return x; }',
    canonicalized: true,
    used,
    createdAt: new Date(Date.now() + seq).toISOString(),
  });
  return id;
}

function attempt(problemId: string, difficulty: Difficulty, solved: boolean, hintsUsed = 0): void {
  db.insertAttempt({
    id: `a-${seq++}`,
    problemId,
    language: 'javascript',
    pattern: 'p',
    difficulty,
    solved,
    hintsUsed,
    testsPassed: solved ? 1 : 0,
    testsTotal: 1,
    code: '',
    createdAt: new Date().toISOString(),
  });
}

function dueReview(problemId: string): void {
  db.db
    .prepare(
      `INSERT OR REPLACE INTO review_queue (problemId, reason, dueAt, attempts, clearedAt, createdAt, rung)
       VALUES (?, 'failed', ?, 1, NULL, ?, 0)`
    )
    .run(problemId, new Date(Date.now() - 86_400_000).toISOString(), new Date().toISOString());
}

const prefs = (p: Partial<PickPrefs>): PickPrefs => ({ ...DEFAULT_PICK_PREFS, ...p });

beforeEach(() => {
  for (const t of ['attempts', 'skill_state', 'problems', 'review_queue', 'near_miss_holds']) db.db.prepare(`DELETE FROM ${t}`).run();
});
afterAll(() => {
  db.db.close();
  rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('no repeats', () => {
  it('a problem with any attempt is never served as fresh, even if never marked used', () => {
    const tried = bank('arrays', 'medium');
    attempt(tried, 'medium', false);
    expect(db.findUnusedProblem('javascript', 'arrays', 'medium')).toBeNull();
    const fresh = bank('arrays', 'medium');
    expect(db.findUnusedProblem('javascript', 'arrays', 'medium')?.id).toBe(fresh);
  });
});

describe('reviews', () => {
  it('off = no review at all; on = only for allowed patterns and difficulties', () => {
    const r = bank('arrays', 'easy', true);
    dueReview(r);
    expect(db.getFilteredDueReview('javascript', prefs({}))?.problemId).toBe(r);
    expect(db.getFilteredDueReview('javascript', prefs({ includeReviews: false }))).toBeNull();
    // An easy review under "mediums only" is filtered out.
    expect(db.getFilteredDueReview('javascript', prefs({ difficulties: ['medium'] }))).toBeNull();
    // A Later pattern never comes back as a review.
    const dp = bank('dynamic-programming', 'medium', true);
    db.db.prepare('DELETE FROM review_queue').run();
    dueReview(dp);
    expect(db.getFilteredDueReview('javascript', prefs({}))).toBeNull();
  });

  it('a review is labelled "Review" and keeps kind review', () => {
    const r = bank('hashing', 'easy', true);
    dueReview(r);
    const intent = scheduler.nextIntent({ language: 'javascript', prefs: prefs({}) });
    expect(intent.kind).toBe('review');
    expect(intent.rationale).toMatch(/^Review/);
    expect(intent.reviewProblemId).toBe(r);
  });
});

describe('nextIntent under a filter', () => {
  it('mediums only, core patterns only: every pick is a Grinding pattern at medium, never back to back', () => {
    const p = prefs({
      difficulties: ['medium'],
      includeReviews: false,
      patterns: { ...allIn('later'), arrays: 'grinding', hashing: 'grinding', stack: 'grinding' },
    });
    const recent: string[] = [];
    for (let i = 0; i < 12; i++) {
      const intent = scheduler.nextIntent({ language: 'javascript', prefs: p, recentTopics: recent, avoidTopic: recent[recent.length - 1] });
      expect(['arrays', 'hashing', 'stack']).toContain(intent.topic);
      expect(intent.difficulty).toBe('medium');
      if (recent.length) expect(intent.topic).not.toBe(recent[recent.length - 1]);
      recent.push(intent.topic);
    }
    // Interleaved: all three patterns show up in 12 picks.
    expect(new Set(recent).size).toBe(3);
  });

  it('the sprinkle goes to the pattern being Learned, at easy', () => {
    bank('graphs', 'easy');
    bank('arrays', 'easy');
    const p = prefs({ patterns: { ...DEFAULT_PICK_PREFS.patterns, graphs: 'learning' } });
    const intent = scheduler.nextIntent({ language: 'javascript', prefs: p, allowSprinkle: true, allowReview: false });
    expect(intent).toMatchObject({ kind: 'sprinkle', topic: 'graphs', difficulty: 'easy' });
    expect(intent.rationale).toMatch(/Learning graphs/);
  });
});

describe('shapeCandidates', () => {
  const c = (topic: Topic, score: number, difficulty: Difficulty = 'easy') => ({
    kind: 'reinforce' as const,
    topic,
    difficulty,
    score,
    rationale: '',
  });

  it('drops Learning and Later patterns, clamps difficulty, caps the score', () => {
    const p = prefs({ difficulties: ['medium'], patterns: { ...DEFAULT_PICK_PREFS.patterns, graphs: 'learning' } });
    const out = scheduler.shapeCandidates([c('arrays', 9), c('graphs', 9), c('dynamic-programming', 9)], p);
    expect(out.map((x) => x.topic)).toEqual(['arrays']);
    expect(out[0].difficulty).toBe('medium');
    expect(out[0].score).toBeLessThanOrEqual(scheduler.SCORE_CAP);
  });

  it('never the last pattern again (unless it is the only one), and recent ones are penalised', () => {
    const out = scheduler.shapeCandidates([c('arrays', 1), c('hashing', 1), c('stack', 1)], DEFAULT_PICK_PREFS, ['hashing', 'arrays']);
    expect(out.map((x) => x.topic)).not.toContain('arrays');
    const hashing = out.find((x) => x.topic === 'hashing')!;
    const stack = out.find((x) => x.topic === 'stack')!;
    expect(hashing.score).toBeLessThan(stack.score);
    expect(scheduler.shapeCandidates([c('arrays', 1)], DEFAULT_PICK_PREFS, ['arrays']).map((x) => x.topic)).toEqual(['arrays']);
  });

  it('one candidate per pattern', () => {
    const out = scheduler.shapeCandidates([c('arrays', 1), c('arrays', 1.2), c('hashing', 1)], DEFAULT_PICK_PREFS);
    expect(out.filter((x) => x.topic === 'arrays')).toHaveLength(1);
  });
});
