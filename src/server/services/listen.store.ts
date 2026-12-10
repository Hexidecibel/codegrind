// =============================================================================
// listen.store — the Listen drill's rows (listen_sessions, listen_cards)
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
  /** Extraction calls (any) and the topic watch's share of them. */
  extractCalls: number;
  extractLiveCalls: number;
  language: string;
  createdAt: string;
  updatedAt: string;
}

/** One problem card (v6). Keyed (sessionId, cardId); variants are a JSON array on disk. */
export interface ListenCardRecord {
  sessionId: string;
  cardId: string;
  ord: number;
  title: string;
  statement: string;
  variants: string[];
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
type RawCard = Omit<ListenCardRecord, 'namedCorrectly' | 'variants'> & { namedCorrectly: number | null; variants: string };

let stmts: ReturnType<typeof prepare> | null = null;
function prepare() {
  return {
    get: db.prepare(`SELECT * FROM listen_sessions WHERE id = ?`),
    upsert: db.prepare(`
      INSERT INTO listen_sessions (id, transcript, thinking, pick, identifiedPattern, maxLevel, namedCorrectly,
                                   hintCalls, liveCalls, costUsd, extractCalls, extractLiveCalls, language, createdAt, updatedAt)
      VALUES (@id, @transcript, @thinking, @pick, @identifiedPattern, @maxLevel, @namedCorrectly,
              @hintCalls, @liveCalls, @costUsd, @extractCalls, @extractLiveCalls, @language, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        transcript = @transcript, thinking = @thinking, pick = @pick, identifiedPattern = @identifiedPattern,
        maxLevel = @maxLevel, namedCorrectly = @namedCorrectly, hintCalls = @hintCalls, liveCalls = @liveCalls,
        costUsd = @costUsd, extractCalls = @extractCalls, extractLiveCalls = @extractLiveCalls,
        language = @language, updatedAt = @updatedAt
    `),
    recent: db.prepare(`
      SELECT s.*, (SELECT COUNT(*) FROM listen_cards c WHERE c.sessionId = s.id) AS cardCount
      FROM listen_sessions s ORDER BY s.createdAt DESC LIMIT ?
    `),
    getCard: db.prepare(`SELECT * FROM listen_cards WHERE sessionId = ? AND cardId = ?`),
    cardCount: db.prepare(`SELECT COUNT(*) AS n FROM listen_cards WHERE sessionId = ?`),
    upsertCard: db.prepare(`
      INSERT INTO listen_cards (sessionId, cardId, ord, title, statement, variants, pick, identifiedPattern, maxLevel,
                                namedCorrectly, hintCalls, liveCalls, costUsd, language, createdAt, updatedAt)
      VALUES (@sessionId, @cardId, @ord, @title, @statement, @variants, @pick, @identifiedPattern, @maxLevel,
              @namedCorrectly, @hintCalls, @liveCalls, @costUsd, @language, @createdAt, @updatedAt)
      ON CONFLICT(sessionId, cardId) DO UPDATE SET
        title = @title, statement = @statement, variants = @variants, pick = @pick, identifiedPattern = @identifiedPattern,
        maxLevel = @maxLevel, namedCorrectly = @namedCorrectly, hintCalls = @hintCalls, liveCalls = @liveCalls,
        costUsd = @costUsd, language = @language, updatedAt = @updatedAt
    `),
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

const bool = (b: boolean | null) => (b === null ? null : b ? 1 : 0);

function parseVariants(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function getCard(sessionId: string, cardId: string): ListenCardRecord | null {
  const r = S().getCard.get(sessionId, cardId) as RawCard | undefined;
  return r ? { ...r, namedCorrectly: r.namedCorrectly === null ? null : r.namedCorrectly === 1, variants: parseVariants(r.variants) } : null;
}

/** How many cards the session has (the next card's `ord`). */
export function cardCount(sessionId: string): number {
  return (S().cardCount.get(sessionId) as { n: number }).n;
}

export function putCard(rec: ListenCardRecord): void {
  S().upsertCard.run({ ...rec, namedCorrectly: bool(rec.namedCorrectly), variants: JSON.stringify(rec.variants) });
}

export function recentSessions(limit = 20): ListenSessionRow[] {
  return (S().recent.all(limit) as (Raw & { cardCount: number })[]).map((x) => ({ ...fromRaw(x), cardCount: x.cardCount })).map((r) => ({
    id: r.id,
    transcript: r.transcript.slice(0, 300),
    pick: isListenTopic(r.pick) ? r.pick : null,
    identifiedPattern: isListenTopic(r.identifiedPattern) ? r.identifiedPattern : null,
    maxLevel: clampLevel(r.maxLevel),
    namedCorrectly: r.namedCorrectly,
    hintCalls: r.hintCalls,
    costUsd: r.costUsd,
    cardCount: r.cardCount,
    createdAt: r.createdAt,
  }));
}
