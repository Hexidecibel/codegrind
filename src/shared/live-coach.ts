// =============================================================================
// live-coach — when Listen's live coach may spend a call (Phase 2)
// =============================================================================
// The live coach watches the "my thinking" stream while the mic is on, and
// after a pause in NEW speech asks for a hint at the CURRENT level (never a
// higher one: it does not escalate). Every call costs money, so the guards
// live here, pure and clock-injected, and the page only wires them up:
//
//   debounce      a call fires only after `pauseMs` (2.5s) with no new speech
//   min gap       at least `minGapMs` (8s) between calls; an early pause waits
//   new words     skip unless >= `minNewWords` (8) words arrived since the last
//                 call (unchanged text = 0 new words)
//   cap           at most `cap` (15) live calls per session, then it stops
//   silence       no speech for `silenceStopMs` (2 min) and it stops itself
//   one at a time a call in flight blocks the next; the pause re-checks after
//
// No I/O, no DOM. The timer functions are injected so tests run on fake time.

import { LISTEN_LIVE_CAP } from './listen.js';

export const LIVE_COACH_DEFAULTS = {
  pauseMs: 2500,
  minGapMs: 8000,
  minNewWords: 8,
  cap: LISTEN_LIVE_CAP,
  silenceStopMs: 120_000,
} as const;

export type LiveCoachConfig = { [K in keyof typeof LIVE_COACH_DEFAULTS]: number };
export type LiveStopReason = 'cap' | 'silence' | 'user';

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/**
 * Words in `current` past the point where it stops agreeing with `sent`
 * (word-wise). Appending counts the new tail; an edit earlier in the text
 * counts everything after the edit; unchanged text is 0.
 */
export function newWordsSince(sent: string, current: string): number {
  const a = words(sent);
  const b = words(current);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return b.length - i;
}

export type LiveDecision =
  | { kind: 'send' }
  | { kind: 'skip'; reason: 'few-words' | 'stopped' | 'in-flight' }
  | { kind: 'wait'; ms: number }
  | { kind: 'stop'; reason: 'cap' };

export interface LiveSnapshot {
  text: string;
  lastSentText: string;
  lastSentAt: number | null;
  calls: number;
  inFlight: boolean;
  stopped: boolean;
}

/** The pause has elapsed: may we call now? Pure. */
export function decideLive(s: LiveSnapshot, now: number, cfg: LiveCoachConfig = LIVE_COACH_DEFAULTS): LiveDecision {
  if (s.stopped) return { kind: 'skip', reason: 'stopped' };
  if (s.calls >= cfg.cap) return { kind: 'stop', reason: 'cap' };
  if (s.inFlight) return { kind: 'skip', reason: 'in-flight' };
  if (newWordsSince(s.lastSentText, s.text) < cfg.minNewWords) return { kind: 'skip', reason: 'few-words' };
  if (s.lastSentAt !== null && now - s.lastSentAt < cfg.minGapMs) return { kind: 'wait', ms: s.lastSentAt + cfg.minGapMs - now };
  return { kind: 'send' };
}

export interface LiveCoachDeps {
  /** Make the call. Resolves when it is done (success or failure). */
  send: (text: string) => Promise<unknown>;
  onStop?: (reason: LiveStopReason) => void;
  /** Called after every state change, for the counter. */
  onChange?: (state: { calls: number; inFlight: boolean; stopped: LiveStopReason | null }) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  config?: Partial<LiveCoachConfig>;
  /**
   * Text that already counts as sent when the coach is armed (default ''):
   * only words past it are "new". The topic watch arms on a card whose
   * problem text was already read, and must not re-check that.
   */
  baseline?: string;
}

export interface LiveCoach {
  /** The thinking stream changed (new speech). Starts the silence clock too. */
  heard(text: string): void;
  /** Speech that is not coaching input (the problem stream): keeps the silence clock alive only. */
  poke(): void;
  stop(reason?: LiveStopReason): void;
  readonly calls: number;
  readonly stopped: LiveStopReason | null;
}

/**
 * The live coach, armed. Starts watching immediately: the silence clock runs
 * from creation, so switching it on and saying nothing stops it after 2 min.
 * Create a new one per session (the cap is per instance).
 */
export function createLiveCoach(deps: LiveCoachDeps): LiveCoach {
  const cfg: LiveCoachConfig = { ...LIVE_COACH_DEFAULTS, ...deps.config };
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let text = deps.baseline ?? '';
  let lastSentText = text;
  let lastSentAt: number | null = null;
  let calls = 0;
  let inFlight = false;
  let stopped: LiveStopReason | null = null;
  let pauseTimer: unknown = null;
  let silenceTimer: unknown = null;

  const changed = () => deps.onChange?.({ calls, inFlight, stopped });

  const clear = (h: unknown) => {
    if (h !== null) clearTimer(h);
  };

  const armSilence = () => {
    clear(silenceTimer);
    silenceTimer = setTimer(() => stop('silence'), cfg.silenceStopMs);
  };

  const evaluate = () => {
    pauseTimer = null;
    const d = decideLive({ text, lastSentText, lastSentAt, calls, inFlight, stopped: stopped !== null }, now(), cfg);
    if (d.kind === 'stop') return stop(d.reason);
    if (d.kind === 'wait') {
      pauseTimer = setTimer(evaluate, d.ms);
      return;
    }
    if (d.kind !== 'send') return;
    const sentText = text;
    calls += 1;
    lastSentText = sentText;
    lastSentAt = now();
    inFlight = true;
    changed();
    void Promise.resolve()
      .then(() => deps.send(sentText))
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        changed();
        if (stopped) return;
        if (calls >= cfg.cap) return stop('cap');
        // Speech that arrived during the call gets its own pause check.
        if (text !== sentText && pauseTimer === null) pauseTimer = setTimer(evaluate, cfg.pauseMs);
      });
  };

  function stop(reason: LiveStopReason = 'user') {
    if (stopped) return;
    stopped = reason;
    clear(pauseTimer);
    clear(silenceTimer);
    pauseTimer = silenceTimer = null;
    changed();
    deps.onStop?.(reason);
  }

  armSilence();

  return {
    heard(next: string) {
      if (stopped || next === text) return;
      text = next;
      armSilence();
      clear(pauseTimer);
      pauseTimer = setTimer(evaluate, cfg.pauseMs);
    },
    poke() {
      if (!stopped) armSilence();
    },
    stop,
    get calls() {
      return calls;
    },
    get stopped() {
      return stopped;
    },
  };
}
