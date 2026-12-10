import { describe, expect, it } from 'vitest';
import { nextSessionRecord, type ListenEvent } from './listen.compute.js';

const ev = (o: Partial<ListenEvent> = {}): ListenEvent => ({
  id: 's1',
  transcript: 'longest substring without repeating characters',
  thinking: '',
  pick: null,
  level: 1,
  called: true,
  language: 'javascript',
  now: new Date('2026-12-10T10:00:00Z'),
  ...o,
});

describe('nextSessionRecord', () => {
  it('starts a session from the first event', () => {
    const r = nextSessionRecord(null, ev({ identified: 'sliding-window', costUsd: 0.002 }));
    expect(r).toMatchObject({ id: 's1', maxLevel: 1, identifiedPattern: 'sliding-window', hintCalls: 1, liveCalls: 0, costUsd: 0.002, namedCorrectly: null });
    expect(r.createdAt).toBe(r.updatedAt);
  });

  it('a free reveal logs the level-0 pick without a call', () => {
    const r = nextSessionRecord(null, ev({ level: 0, pick: 'two-pointer', called: false }));
    expect(r).toMatchObject({ maxLevel: 0, pick: 'two-pointer', hintCalls: 0, costUsd: 0, identifiedPattern: null, namedCorrectly: null });
  });

  it('a later hint classifies it and settles whether the pick was right; maxLevel only rises', () => {
    const a = nextSessionRecord(null, ev({ level: 0, pick: 'two-pointer', called: false }));
    const b = nextSessionRecord(a, ev({ level: 3, identified: 'sliding-window', costUsd: 0.003, now: new Date('2026-12-10T10:01:00Z') }));
    expect(b).toMatchObject({ pick: 'two-pointer', identifiedPattern: 'sliding-window', namedCorrectly: false, maxLevel: 3, hintCalls: 1 });
    const c = nextSessionRecord(b, ev({ level: 2, identified: null, live: true, costUsd: 0.001, now: new Date('2026-12-10T10:02:00Z') }));
    expect(c).toMatchObject({ maxLevel: 3, identifiedPattern: 'sliding-window', hintCalls: 2, liveCalls: 1 });
    expect(c.costUsd).toBeCloseTo(0.004);
    expect(c.createdAt).toBe(a.createdAt);
    expect(c.updatedAt).toBe('2026-12-10T10:02:00.000Z');
  });

  it('a right pick is recorded as right', () => {
    const r = nextSessionRecord(null, ev({ pick: 'sliding-window', identified: 'sliding-window' }));
    expect(r.namedCorrectly).toBe(true);
  });

  it('ignores junk picks and classifications', () => {
    const r = nextSessionRecord(null, ev({ pick: 'nope', identified: 'bogus' }));
    expect(r.pick).toBeNull();
    expect(r.identifiedPattern).toBeNull();
  });
});
