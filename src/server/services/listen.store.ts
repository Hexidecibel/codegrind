// =============================================================================
// listen.store — the Listen drill's rows (listen_sessions)
// =============================================================================
// Same connection as db.ts; statements prepared lazily. Reads and writes only
// its own table.

import { db } from './db.js';
import { clampLevel, isListenTopic, type ListenSessionRow } from '../../shared/listen.js';

export interface ListenSessionRecord {
  id: string;
  transcript: string;
  thinking: string;
  pick: string | null;
  identifiedPattern: string | null;
  maxLevel: number;
  namedCorrectly: boolean | null;
  hintCalls: number;
  liveCalls: number;
  costUsd: number;
  language: string;
  createdAt: string;
  updatedAt: string;
}

type Raw = Omit<ListenSessionRecord, 'namedCorrectly'> & { namedCorrectly: number | null };

let stmts: ReturnType<typeof prepare> | null = null;
function prepare() {
  return {
    get: db.prepare(`SELECT * FROM listen_sessions WHERE id = ?`),
    upsert: db.prepare(`
      INSERT INTO listen_sessions (id, transcript, thinking, pick, identifiedPattern, maxLevel, namedCorrectly,
                                   hintCalls, liveCalls, costUsd, language, createdAt, updatedAt)
      VALUES (@id, @transcript, @thinking, @pick, @identifiedPattern, @maxLevel, @namedCorrectly,
              @hintCalls, @liveCalls, @costUsd, @language, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        transcript = @transcript, thinking = @thinking, pick = @pick, identifiedPattern = @identifiedPattern,
        maxLevel = @maxLevel, namedCorrectly = @namedCorrectly, hintCalls = @hintCalls, liveCalls = @liveCalls,
        costUsd = @costUsd, language = @language, updatedAt = @updatedAt
    `),
    recent: db.prepare(`SELECT * FROM listen_sessions ORDER BY createdAt DESC LIMIT ?`),
  };
}
const S = () => (stmts ??= prepare());

const fromRaw = (r: Raw): ListenSessionRecord => ({
  ...r,
  namedCorrectly: r.namedCorrectly === null ? null : r.namedCorrectly === 1,
});

export function getSession(id: string): ListenSessionRecord | null {
  const r = S().get.get(id) as Raw | undefined;
  return r ? fromRaw(r) : null;
}

export function putSession(rec: ListenSessionRecord): void {
  S().upsert.run({ ...rec, namedCorrectly: rec.namedCorrectly === null ? null : rec.namedCorrectly ? 1 : 0 });
}

export function recentSessions(limit = 20): ListenSessionRow[] {
  return (S().recent.all(limit) as Raw[]).map(fromRaw).map((r) => ({
    id: r.id,
    transcript: r.transcript.slice(0, 300),
    pick: isListenTopic(r.pick) ? r.pick : null,
    identifiedPattern: isListenTopic(r.identifiedPattern) ? r.identifiedPattern : null,
    maxLevel: clampLevel(r.maxLevel),
    namedCorrectly: r.namedCorrectly,
    hintCalls: r.hintCalls,
    costUsd: r.costUsd,
    createdAt: r.createdAt,
  }));
}
