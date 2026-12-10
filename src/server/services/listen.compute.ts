// =============================================================================
// listen.compute — how one Listen event moves its session and card rows. Pure.
// =============================================================================

import { clampLevel, isListenTopic, namedCorrectly } from '../../shared/listen.js';
import type { ListenCardRecord, ListenSessionRecord } from './listen.store.js';

export interface ListenEvent {
  id: string;
  transcript: string;
  thinking: string;
  pick: string | null;
  /** The level asked for; 0 = a free reveal. */
  level: number;
  /** The hint call's classification, when there was a call. */
  identified?: string | null;
  /** A model call happened (counts toward hintCalls). */
  called: boolean;
  live?: boolean;
  costUsd?: number | null;
  language: string;
  now: Date;
}

/**
 * prev (or nothing) + one event → the row to write. maxLevel only ever rises;
 * the classification sticks once made (a later call that fails to classify
 * does not erase it); namedCorrectly follows the pick and the classification.
 */
export function nextSessionRecord(prev: ListenSessionRecord | null, e: ListenEvent): ListenSessionRecord {
  const iso = e.now.toISOString();
  const pick = isListenTopic(e.pick) ? e.pick : prev?.pick ?? null;
  const identified = (isListenTopic(e.identified) ? e.identified : null) ?? prev?.identifiedPattern ?? null;
  return {
    id: e.id,
    transcript: e.transcript.slice(0, 8000),
    thinking: e.thinking.slice(0, 4000),
    pick,
    identifiedPattern: identified,
    maxLevel: Math.max(prev?.maxLevel ?? 0, clampLevel(e.level)),
    namedCorrectly: namedCorrectly(pick, identified),
    hintCalls: (prev?.hintCalls ?? 0) + (e.called ? 1 : 0),
    liveCalls: (prev?.liveCalls ?? 0) + (e.called && e.live ? 1 : 0),
    costUsd: (prev?.costUsd ?? 0) + (e.costUsd ?? 0),
    extractCalls: prev?.extractCalls ?? 0,
    extractLiveCalls: prev?.extractLiveCalls ?? 0,
    language: e.language,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
  };
}

export interface ListenCardEvent extends Omit<ListenEvent, 'id' | 'thinking'> {
  sessionId: string;
  cardId: string;
  /** Position for a NEW card (ignored once the card exists). */
  ord: number;
  title: string;
  variants: string[];
}

/** Same rules as the session row, per card: maxLevel rises, classification sticks, live calls count per card. */
export function nextCardRecord(prev: ListenCardRecord | null, e: ListenCardEvent): ListenCardRecord {
  const iso = e.now.toISOString();
  const pick = isListenTopic(e.pick) ? e.pick : prev?.pick ?? null;
  const identified = (isListenTopic(e.identified) ? e.identified : null) ?? prev?.identifiedPattern ?? null;
  return {
    sessionId: e.sessionId,
    cardId: e.cardId,
    ord: prev?.ord ?? e.ord,
    title: e.title.slice(0, 120) || prev?.title || '',
    statement: e.transcript.slice(0, 8000) || prev?.statement || '',
    variants: e.variants.length ? e.variants.slice(-6).map((v) => v.slice(0, 500)) : prev?.variants ?? [],
    pick,
    identifiedPattern: identified,
    maxLevel: Math.max(prev?.maxLevel ?? 0, clampLevel(e.level)),
    namedCorrectly: namedCorrectly(pick, identified),
    hintCalls: (prev?.hintCalls ?? 0) + (e.called ? 1 : 0),
    liveCalls: (prev?.liveCalls ?? 0) + (e.called && e.live ? 1 : 0),
    costUsd: (prev?.costUsd ?? 0) + (e.costUsd ?? 0),
    language: e.language,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
  };
}

/** An extraction call moves only the session's counters and cost (the transcript stays the hint's). */
export function nextSessionAfterExtract(
  prev: ListenSessionRecord | null,
  e: { id: string; live: boolean; costUsd: number; language: string; now: Date }
): ListenSessionRecord {
  const iso = e.now.toISOString();
  return {
    id: e.id,
    transcript: prev?.transcript ?? '',
    thinking: prev?.thinking ?? '',
    pick: prev?.pick ?? null,
    identifiedPattern: prev?.identifiedPattern ?? null,
    maxLevel: prev?.maxLevel ?? 0,
    namedCorrectly: prev?.namedCorrectly ?? null,
    hintCalls: prev?.hintCalls ?? 0,
    liveCalls: prev?.liveCalls ?? 0,
    costUsd: (prev?.costUsd ?? 0) + e.costUsd,
    extractCalls: (prev?.extractCalls ?? 0) + 1,
    extractLiveCalls: (prev?.extractLiveCalls ?? 0) + (e.live ? 1 : 0),
    language: prev?.language ?? e.language,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
  };
}
