// =============================================================================
// routes/listen — the Listen drill over HTTP, against a real (temporary) database
// =============================================================================
// The model call is faked; everything else is real. Pinned:
//   * level 0 never calls the model; Reveal is the cached primer for the pick;
//   * levels 1-2 never show the pattern and their text passes the leak gate;
//   * level >= 3 shows the pattern; the classification is logged at every level;
//   * the session row records max level, pick, namedCorrectly, calls and cost;
//   * maxLevel >= 3 feeds today's miss topics; nothing touches attempts / skill_state / review_queue.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const fake = vi.hoisted(() => ({ runListenHint: vi.fn() }));
vi.mock('../services/llm.listen.js', () => ({ runListenHint: fake.runListenHint }));

const TEST_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'codegrind-listen-test-'));
if (!TEST_DATA_DIR.startsWith(tmpdir())) {
  throw new Error(`refusing to run: test DATA_DIR ${TEST_DATA_DIR} is not under ${tmpdir()}`);
}
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.CODEGRIND_TZ = 'America/Los_Angeles';

const { listenRoutes } = await import('./listen.js');
const { db, insertPrimer } = await import('../services/db.js');
const { todayMissTopics } = await import('../services/today.service.js');

const app = new Hono();
app.route('/api', listenRoutes);

afterAll(() => {
  db.close();
  rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const post = (url: string, body?: unknown) =>
  app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const row = (id: string) => db.prepare(`SELECT * FROM listen_sessions WHERE id = ?`).get(id) as Record<string, unknown>;

const META = {
  servedModel: 'claude-haiku-5-5',
  usage: { inputTokens: 900, outputTokens: 200, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
};
const answer = (hint: string, pattern = 'sliding-window') => ({
  result: { pattern, thinkingVerdict: 'none', hint, level: 1 },
  meta: META,
});

const PROBLEM = 'Given a string s, find the length of the longest substring without repeating characters.';

beforeEach(() => {
  for (const t of ['listen_sessions', 'pattern_primers']) db.prepare(`DELETE FROM ${t}`).run();
  fake.runListenHint.mockReset();
  insertPrimer({
    pattern: 'sliding-window',
    recognitionCues: ['contiguous run', 'longest/shortest with a condition'],
    template: 'let lo = 0;',
    pitfalls: ['shrink before you record'],
    example: { title: 'Longest Unique Run', insight: 'Grow right, shrink left.' },
  });
});

describe('level 0 — Silent', () => {
  it('refuses a model call and serves the cached primer for the pick on Reveal, logging the session', async () => {
    const h = await post('/api/listen/hint', { transcript: PROBLEM, level: 0 });
    expect(h.status).toBe(400);
    const r = await post('/api/listen/reveal', { transcript: PROBLEM, pick: 'sliding-window', approach: 'grow and shrink' });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { sessionId: string; primer: { cues: string[] } | null };
    expect(body.primer?.cues).toContain('contiguous run');
    expect(fake.runListenHint).not.toHaveBeenCalled();
    expect(row(body.sessionId)).toMatchObject({ pick: 'sliding-window', maxLevel: 0, hintCalls: 0, costUsd: 0, namedCorrectly: null });
  });

  it('a pick with no cached primer reveals null, still for free', async () => {
    const r = await post('/api/listen/reveal', { transcript: PROBLEM, pick: 'trie' });
    expect(((await r.json()) as { primer: unknown }).primer).toBeNull();
    expect(fake.runListenHint).not.toHaveBeenCalled();
  });

  it('rejects a junk pick', async () => {
    expect((await post('/api/listen/reveal', { transcript: PROBLEM, pick: 'magic' })).status).toBe(400);
  });
});

describe('hints', () => {
  it('level 2 hides the pattern and strips a sentence that names it, but logs the classification', async () => {
    fake.runListenHint.mockResolvedValue(answer('Notice "without repeating". Keep a sliding window of distinct chars.'));
    const r = await post('/api/listen/hint', { transcript: PROBLEM, level: 2 });
    const b = (await r.json()) as { sessionId: string; text: string; pattern: unknown; filtered: boolean; costUsd: number };
    expect(b.text).toBe('Notice "without repeating".');
    expect(b.filtered).toBe(true);
    expect(b.pattern).toBeNull();
    expect(row(b.sessionId)).toMatchObject({ identifiedPattern: 'sliding-window', maxLevel: 2, hintCalls: 1 });
    expect(fake.runListenHint.mock.calls[0][0]).toMatchObject({ level: 2, languageName: 'JavaScript', fence: 'javascript' });
  });

  it('"one more" on the same session climbs, shows the pattern at 3, and settles the level-0 pick', async () => {
    const rv = (await (await post('/api/listen/reveal', { transcript: PROBLEM, pick: 'two-pointer' })).json()) as { sessionId: string };
    fake.runListenHint.mockResolvedValue(answer('Sliding window: the window holds distinct chars.'));
    const r = await post('/api/listen/hint', { sessionId: rv.sessionId, transcript: PROBLEM, level: 3, pick: 'two-pointer', prior: ['a nudge'] });
    const b = (await r.json()) as { sessionId: string; pattern: string; filtered: boolean; hintCalls: number };
    expect(b).toMatchObject({ sessionId: rv.sessionId, pattern: 'sliding-window', filtered: false, hintCalls: 1 });
    expect(row(rv.sessionId)).toMatchObject({ pick: 'two-pointer', namedCorrectly: 0, maxLevel: 3 });
  });

  it('needs a transcript', async () => {
    expect((await post('/api/listen/hint', { transcript: '  ', level: 1 })).status).toBe(400);
  });

  it('feeds today\'s miss topics only at level >= 3, and never writes a solve', async () => {
    fake.runListenHint.mockResolvedValueOnce(answer('What repeats?', 'trie'));
    await post('/api/listen/hint', { transcript: 'a trie problem', level: 1 });
    fake.runListenHint.mockResolvedValueOnce(answer('Sliding window.', 'sliding-window'));
    await post('/api/listen/hint', { transcript: PROBLEM, level: 4 });
    expect(todayMissTopics()).toContain('sliding-window');
    expect(todayMissTopics()).not.toContain('trie');
    expect(count('attempts')).toBe(0);
    expect(count('skill_state')).toBe(0);
    expect(count('review_queue')).toBe(0);
  });

  it('lists recent sessions', async () => {
    fake.runListenHint.mockResolvedValue(answer('What repeats?'));
    await post('/api/listen/hint', { transcript: PROBLEM, level: 1 });
    const h = (await (await app.request('/api/listen/history')).json()) as { sessions: { maxLevel: number }[] };
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].maxLevel).toBe(1);
  });

  it('counts live calls and refuses the 16th live call for one problem (manual hints still work)', async () => {
    fake.runListenHint.mockResolvedValue(answer('What repeats?'));
    const first = (await (await post('/api/listen/hint', { transcript: PROBLEM, level: 2, live: true })).json()) as {
      sessionId: string;
      liveCalls: number;
    };
    expect(first.liveCalls).toBe(1);
    db.prepare('UPDATE listen_sessions SET liveCalls = 15 WHERE id = ?').run(first.sessionId);
    const r = await post('/api/listen/hint', { sessionId: first.sessionId, transcript: PROBLEM, level: 2, live: true });
    expect(r.status).toBe(429);
    expect(fake.runListenHint).toHaveBeenCalledTimes(1);
    const manual = await post('/api/listen/hint', { sessionId: first.sessionId, transcript: PROBLEM, level: 2 });
    expect(manual.status).toBe(200);
    expect(row(first.sessionId)).toMatchObject({ hintCalls: 2, liveCalls: 15, maxLevel: 2 });
  });
});
