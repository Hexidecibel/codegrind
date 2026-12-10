// =============================================================================
// listen.compute — how one Listen event moves its session row. Pure.
// =============================================================================

import { clampLevel, isListenTopic, namedCorrectly } from '../../shared/listen.js';
import type { ListenSessionRecord } from './listen.store.js';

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
    language: e.language,
    createdAt: prev?.createdAt ?? iso,
    updatedAt: iso,
  };
}
