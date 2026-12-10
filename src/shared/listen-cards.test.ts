import { describe, expect, it } from 'vitest';
import {
  activeCard,
  cardEstablished,
  cardLabel,
  cardPristine,
  cardsReducer,
  extractRefs,
  initialCards,
  problemText,
  topLevel,
  withVariant,
  type CardsAction,
  type CardsState,
} from './listen-cards';

const run = (s: CardsState, ...actions: CardsAction[]) => actions.reduce(cardsReducer, s);
const hint = (cardId: string, level: 1 | 2 | 3 = 1, live = false, liveCalls = 0): CardsAction => ({
  type: 'hint',
  cardId,
  hint: { level, text: `h${level}`, pattern: null, filtered: false, live },
  liveCalls,
});

describe('cards: new / select / per-card state', () => {
  it('starts with one blank active card at the chosen level', () => {
    const s = initialCards(2);
    expect(s.cards).toHaveLength(1);
    expect(activeCard(s)).toMatchObject({ id: 'c1', level: 2, hints: [], variants: [] });
    expect(cardPristine(activeCard(s))).toBe(true);
  });

  it('"New problem" on a pristine card reuses it; otherwise adds and activates a fresh card', () => {
    let s = run(initialCards(1), { type: 'new', level: 3 });
    expect(s.cards).toHaveLength(1);
    expect(activeCard(s).level).toBe(3);
    s = run(s, { type: 'appendRaw', chunk: 'given an array of numbers' }, { type: 'new', level: 2 });
    expect(s.cards.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(s.activeId).toBe('c2');
    expect(activeCard(s)).toMatchObject({ raw: '', level: 2 });
  });

  it('speech, thinking, hints and live counters stay on their own card', () => {
    let s = run(initialCards(1), { type: 'appendRaw', chunk: 'two sum' }, hint('c1', 1, true, 1), { type: 'new', level: 2 });
    s = run(s, { type: 'appendRaw', chunk: 'merge intervals' }, { type: 'thinking', text: 'sort first' }, hint('c2', 2));
    const [a, b] = s.cards;
    expect(a).toMatchObject({ raw: 'two sum', thinking: '', liveCalls: 1 });
    expect(a.hints.map((h) => h.level)).toEqual([1]);
    expect(b).toMatchObject({ raw: 'merge intervals', thinking: 'sort first', liveCalls: 0 });
    expect(topLevel(b)).toBe(2);
    s = run(s, { type: 'select', id: 'c1' });
    expect(activeCard(s).raw).toBe('two sum');
    expect(run(s, { type: 'select', id: 'nope' }).activeId).toBe('c1');
  });

  it('locks the level once a card has a hint', () => {
    const s = run(initialCards(1), { type: 'appendRaw', chunk: 'x' }, hint('c1'), { type: 'level', level: 4 });
    expect(activeCard(s).level).toBe(1);
  });

  it('labels: title, else the first words, else "Problem n"', () => {
    const s = initialCards(1);
    expect(cardLabel(activeCard(s), 0)).toBe('Problem 1');
    const t = run(s, { type: 'raw', text: 'given an array of integers nums and a target' });
    expect(cardLabel(activeCard(t), 0)).toBe('given an array of…');
    expect(cardLabel(activeCard(run(t, { type: 'title', text: 'Two Sum' })), 0)).toBe('Two Sum');
  });
});

describe('variants (follow-ups)', () => {
  it('withVariant trims, dedupes case-insensitively, keeps the newest 6', () => {
    expect(withVariant([], '  what if sorted?  ')).toEqual(['what if sorted?']);
    expect(withVariant(['what if sorted?'], 'What if SORTED?')).toEqual(['what if sorted?']);
    expect(withVariant(['a'], '   ')).toEqual(['a']);
    expect(withVariant(['1', '2', '3', '4', '5', '6'], '7')).toEqual(['2', '3', '4', '5', '6', '7']);
  });

  it('attaches to the active card; hints remember which variant they answered', () => {
    let s = run(initialCards(1), { type: 'raw', text: 'two sum' }, hint('c1'));
    s = run(s, { type: 'addVariant', constraint: 'what if the input is sorted?' }, hint('c1', 2));
    expect(activeCard(s).variants).toEqual(['what if the input is sorted?']);
    expect(activeCard(s).hints.map((h) => h.variant)).toEqual([0, 1]);
    s = run(s, { type: 'removeVariant', index: 0 });
    expect(activeCard(s).variants).toEqual([]);
  });
});

describe('extraction proposals', () => {
  const twoSum = { title: 'Two Sum', statement: 'Given an array of integers and a target, return indices of two numbers that add up to the target.', variants: [] };
  const merge = {
    title: 'Merge Intervals',
    statement: 'Given a list of intervals, merge all overlapping intervals.',
    variants: ['What if the input is already sorted?'],
  };

  it('proposes, then the first accept fills the current card (no clean statement yet), the next makes a new card', () => {
    let s = run(initialCards(2), { type: 'raw', text: 'so um hi, first one is two sum... then merge intervals' });
    s = run(s, { type: 'extracted', problems: [twoSum, merge], followUps: [], live: false });
    expect(s.proposals.map((p) => p.title)).toEqual(['Two Sum', 'Merge Intervals']);
    expect(s.noProblem).toBe(false);
    s = run(s, { type: 'acceptProposal', id: s.proposals[0].id, activate: false, level: 2 });
    expect(s.cards).toHaveLength(1);
    expect(activeCard(s)).toMatchObject({ title: 'Two Sum', statement: twoSum.statement });
    expect(problemText(activeCard(s))).toBe(twoSum.statement);
    s = run(s, { type: 'acceptProposal', id: s.proposals[0].id, activate: false, level: 2 });
    expect(s.cards).toHaveLength(2);
    expect(s.activeId).toBe('c1');
    expect(s.cards[1]).toMatchObject({ title: 'Merge Intervals', variants: ['What if the input is already sorted?'], level: 2 });
    expect(s.proposals).toEqual([]);
  });

  it('edit before accept; discard drops it', () => {
    let s = run(initialCards(1), { type: 'extracted', problems: [twoSum], followUps: [], live: false });
    const id = s.proposals[0].id;
    s = run(s, { type: 'editProposal', id, title: 'Pair sum', statement: 'Find a pair.' });
    expect(s.proposals[0]).toMatchObject({ title: 'Pair sum', statement: 'Find a pair.' });
    expect(run(s, { type: 'discardProposal', id }).proposals).toEqual([]);
  });

  it('nothing found → noProblem (manual only); a live miss stays quiet', () => {
    expect(run(initialCards(1), { type: 'extracted', problems: [], followUps: [], live: false }).noProblem).toBe(true);
    expect(run(initialCards(1), { type: 'extracted', problems: [], followUps: [], live: true }).noProblem).toBe(false);
  });

  it('skips a proposal that repeats a card or a pending proposal', () => {
    let s = run(initialCards(1), { type: 'statement', text: twoSum.statement }, { type: 'title', text: 'Two Sum' });
    s = run(s, { type: 'extracted', problems: [twoSum, merge, { ...merge, title: 'merge intervals!' }], followUps: [], live: true });
    expect(s.proposals.map((p) => p.title)).toEqual(['Merge Intervals']);
  });

  it('a live "Start card" on an established card creates and switches; nothing switches by itself', () => {
    let s = run(initialCards(1), { type: 'statement', text: twoSum.statement }, hint('c1'));
    expect(cardEstablished(activeCard(s))).toBe(true);
    s = run(s, { type: 'extracted', problems: [merge], followUps: [], live: true });
    expect(s.activeId).toBe('c1');
    expect(s.proposals[0].live).toBe(true);
    s = run(s, { type: 'acceptProposal', id: s.proposals[0].id, activate: true, level: 3 });
    expect(s.activeId).toBe('c2');
    expect(activeCard(s)).toMatchObject({ title: 'Merge Intervals', level: 3 });
  });

  it('follow-ups attach to their card on accept; unknown cards and repeats are dropped', () => {
    let s = run(initialCards(1), { type: 'statement', text: twoSum.statement });
    s = run(s, {
      type: 'extracted',
      problems: [],
      followUps: [
        { cardId: 'c1', constraint: 'What if it is sorted?' },
        { cardId: 'c1', constraint: 'what if it is sorted?' },
        { cardId: 'c9', constraint: 'O(1) space?' },
      ],
      live: false,
    });
    expect(s.followUps).toHaveLength(1);
    expect(s.noProblem).toBe(false);
    s = run(s, { type: 'acceptFollowUp', id: s.followUps[0].id });
    expect(activeCard(s).variants).toEqual(['What if it is sorted?']);
    expect(s.followUps).toEqual([]);
  });

  it('extractRefs lists cards that have problem text', () => {
    const s = run(initialCards(1), { type: 'raw', text: 'two sum' }, { type: 'new', level: 1 });
    expect(extractRefs(s)).toEqual([{ id: 'c1', title: '', statement: 'two sum' }]);
    // The card being extracted from only counts once it has a clean statement.
    expect(extractRefs(s, 'c1')).toEqual([]);
    const t = run(initialCards(1), { type: 'raw', text: 'um two sum' }, { type: 'statement', text: 'Two sum.' });
    expect(extractRefs(t, 'c1')).toEqual([{ id: 'c1', title: '', statement: 'Two sum.' }]);
  });

  it('reset starts over', () => {
    const s = run(initialCards(1), { type: 'raw', text: 'x' }, { type: 'new', level: 1 }, { type: 'reset', level: 4 });
    expect(s).toEqual(initialCards(4));
  });
});
