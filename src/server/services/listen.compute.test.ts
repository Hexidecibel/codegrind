import { describe, expect, it } from 'vitest';
import { nextCardRecord, nextSessionAfterExtract, nextSessionRecord, type ListenCardEvent, type ListenEvent } from './listen.compute.js';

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

const cev = (o: Partial<ListenCardEvent> = {}): ListenCardEvent => ({
  sessionId: 's1',
  cardId: 'c2',
  ord: 1,
  title: 'Interval merge',
  transcript: 'Given intervals, merge the overlapping ones.',
  variants: [],
  pick: null,
  level: 2,
  called: true,
  language: 'javascript',
  now: new Date('2026-12-10T10:00:00Z'),
  ...o,
});

describe('nextCardRecord', () => {
  it('starts a card and counts its own live calls', () => {
    const a = nextCardRecord(null, cev({ live: true, costUsd: 0.001 }));
    expect(a).toMatchObject({ cardId: 'c2', ord: 1, hintCalls: 1, liveCalls: 1, maxLevel: 2, variants: [] });
    const b = nextCardRecord(a, cev({ ord: 7, level: 4, identified: 'intervals', variants: ['what if sorted?'], now: new Date('2026-12-10T10:05:00Z') }));
    expect(b).toMatchObject({ ord: 1, maxLevel: 4, identifiedPattern: 'intervals', hintCalls: 2, liveCalls: 1, variants: ['what if sorted?'] });
    expect(b.createdAt).toBe(a.createdAt);
  });

  it('keeps stored title, statement and variants when an event omits them', () => {
    const a = nextCardRecord(null, cev({ variants: ['v1'] }));
    const b = nextCardRecord(a, cev({ title: '', transcript: '', variants: [], level: 0, called: false, pick: 'two-pointer' }));
    expect(b).toMatchObject({ title: 'Interval merge', statement: a.statement, variants: ['v1'], pick: 'two-pointer', hintCalls: 1 });
  });
});

describe('nextSessionAfterExtract', () => {
  it('counts extraction calls and cost without touching hint counters', () => {
    const s = nextSessionRecord(null, ev({ costUsd: 0.002 }));
    const a = nextSessionAfterExtract(s, { id: 's1', live: true, costUsd: 0.0005, language: 'javascript', now: new Date('2026-12-10T10:03:00Z') });
    expect(a).toMatchObject({ hintCalls: 1, extractCalls: 1, extractLiveCalls: 1, transcript: s.transcript });
    expect(a.costUsd).toBeCloseTo(0.0025);
    const b = nextSessionAfterExtract(null, { id: 's9', live: false, costUsd: 0.001, language: 'go', now: new Date() });
    expect(b).toMatchObject({ extractCalls: 1, extractLiveCalls: 0, hintCalls: 0, transcript: '' });
  });
});
