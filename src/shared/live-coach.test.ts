import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveCoach, decideLive, LIVE_COACH_DEFAULTS, newWordsSince, type LiveStopReason } from './live-coach';

const W = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `w${i + from}`).join(' ');

describe('newWordsSince', () => {
  it('counts the appended tail, 0 when unchanged, everything after an edit', () => {
    expect(newWordsSince('', 'a b c')).toBe(3);
    expect(newWordsSince('a b c', 'a b c')).toBe(0);
    expect(newWordsSince('a b c', 'A b, c d e')).toBe(2);
    expect(newWordsSince('a b c', 'a x c')).toBe(2);
  });
});

describe('decideLive', () => {
  const base = { text: W(10), lastSentText: '', lastSentAt: null, calls: 0, inFlight: false, stopped: false };
  it('sends, skips, waits, stops', () => {
    expect(decideLive(base, 0).kind).toBe('send');
    expect(decideLive({ ...base, text: W(7) }, 0)).toEqual({ kind: 'skip', reason: 'few-words' });
    expect(decideLive({ ...base, inFlight: true }, 0)).toEqual({ kind: 'skip', reason: 'in-flight' });
    expect(decideLive({ ...base, lastSentAt: 1000 }, 4000)).toEqual({ kind: 'wait', ms: 5000 });
    expect(decideLive({ ...base, calls: 15 }, 0)).toEqual({ kind: 'stop', reason: 'cap' });
    expect(decideLive({ ...base, stopped: true }, 0)).toEqual({ kind: 'skip', reason: 'stopped' });
  });
});

describe('createLiveCoach (fake timers)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = () => {
    const sent: string[] = [];
    const stops: LiveStopReason[] = [];
    const coach = createLiveCoach({
      send: async (t) => {
        sent.push(t);
      },
      onStop: (r) => stops.push(r),
      now: () => Date.now(),
    });
    return { coach, sent, stops };
  };

  it('debounces: fires 2.5s after the LAST new speech, not before', async () => {
    const { coach, sent } = make();
    coach.heard(W(5));
    await vi.advanceTimersByTimeAsync(2000);
    coach.heard(W(10));
    await vi.advanceTimersByTimeAsync(2400);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([W(10)]);
  });

  it('skips when fewer than 8 new words, or the text is unchanged', async () => {
    const { coach, sent } = make();
    coach.heard(W(7));
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(0);
    coach.heard(W(8));
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(1);
    coach.heard(W(8)); // unchanged: not even a re-check
    coach.heard(W(12)); // only 4 new
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(1);
  });

  it('keeps 8s between calls: an early pause waits out the gap', async () => {
    const { coach, sent } = make();
    coach.heard(W(8));
    await vi.advanceTimersByTimeAsync(2500); // call 1 at t=2.5s
    coach.heard(W(16));
    await vi.advanceTimersByTimeAsync(2500); // t=5s, gap not met
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5400); // t=10.4s
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100); // t=10.5s = 2.5 + 8
    expect(sent).toHaveLength(2);
  });

  it('never runs two calls at once; speech during a call gets a pause check after', async () => {
    let release!: () => void;
    const sent: string[] = [];
    const coach = createLiveCoach({
      send: (t) => {
        sent.push(t);
        return new Promise<void>((r) => (release = r));
      },
    });
    coach.heard(W(8));
    await vi.advanceTimersByTimeAsync(2500);
    coach.heard(W(16));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(1); // still in flight
    release();
    await vi.advanceTimersByTimeAsync(2500);
    expect(sent).toHaveLength(2);
  });

  it('caps at 15 calls per session and stops itself', async () => {
    const { coach, sent, stops } = make();
    for (let i = 1; i <= 20; i++) {
      coach.heard(W(8 * i));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(sent).toHaveLength(LIVE_COACH_DEFAULTS.cap);
    expect(coach.calls).toBe(15);
    expect(stops).toEqual(['cap']);
    expect(coach.stopped).toBe('cap');
  });

  it('stops after 2 minutes of silence, measured from the last new speech', async () => {
    const { coach, stops } = make();
    await vi.advanceTimersByTimeAsync(100_000);
    coach.heard(W(3)); // resets the silence clock
    await vi.advanceTimersByTimeAsync(119_000);
    expect(stops).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stops).toEqual(['silence']);
  });

  it('a user stop cancels the pending call; a failed send still counts and frees the slot', async () => {
    const { coach, sent, stops } = make();
    coach.heard(W(8));
    coach.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(0);
    expect(stops).toEqual(['user']);

    const coach2 = createLiveCoach({ send: () => Promise.reject(new Error('502')) });
    coach2.heard(W(8));
    await vi.advanceTimersByTimeAsync(2500);
    coach2.heard(W(16));
    await vi.advanceTimersByTimeAsync(8000);
    expect(coach2.calls).toBe(2);
  });
});

describe('poke', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('keeps the silence clock alive without counting words', async () => {
    const sent: string[] = [];
    const stops: string[] = [];
    const coach = createLiveCoach({ send: async (t) => void sent.push(t), onStop: (r) => stops.push(r) });
    await vi.advanceTimersByTimeAsync(110_000);
    coach.poke();
    await vi.advanceTimersByTimeAsync(110_000);
    expect(stops).toEqual([]);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stops).toEqual(['silence']);
  });
});
