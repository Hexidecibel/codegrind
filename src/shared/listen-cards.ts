// =============================================================================
// listen-cards — a Listen session as an ordered list of problem cards (pure)
// =============================================================================
// One session, many problems: a friend asking a second question, a video
// moving on, a list read aloud. Each card owns its problem (the raw text heard
// into it, plus an optional CLEAN statement), its help level, its hint stack,
// its follow-up variants ("what if it's sorted?"), its thinking and its live
// coach counter. The ACTIVE card is where speech, hints and the live coach go.
//
//   raw         what the Problem stream heard (or was typed) while this card
//               was active. Messy is fine.
//   statement   the clean statement (accepted from extraction, or typed). Hints
//               use it when set, else the raw text (the one-problem, typed
//               case keeps working unchanged).
//   variants    follow-up constraints, oldest first. Hints address the NEWEST
//               in the context of the original.
//
// Extraction proposals wait here until the user accepts or discards them; the
// topic watch only ever PROPOSES (accepting is the switch, never automatic).
//
// Pure: a reducer and a few selectors. Ids come from a counter in the state
// (c1, c2 … / p1, p2 …), so the reducer stays deterministic. The server keys a
// card by (sessionId, cardId).

import { clampLevel, type ListenLevel, type ListenRevealResponse } from './listen.js';
import { MAX_VARIANTS, isSameProblem, type ExtractedFollowUp, type ExtractedProblem } from './listen-extract.js';
import type { Topic } from './types.js';

export interface CardHint {
  level: ListenLevel;
  text: string;
  pattern: Topic | null;
  filtered: boolean;
  live: boolean;
  /** How many variants the card had when this hint came (0 = the original). */
  variant: number;
}

export interface ListenCard {
  id: string;
  title: string;
  raw: string;
  statement: string;
  thinking: string;
  variants: string[];
  /** The level chosen for this card; locked once it has a hint or a reveal. */
  level: ListenLevel;
  hints: CardHint[];
  liveCalls: number;
  pick: Topic | null;
  reveal: ListenRevealResponse | null;
}

export interface ProposedCard {
  id: string;
  title: string;
  statement: string;
  variants: string[];
  /** From the topic watch ("Looks like a new problem"), not the Extract button. */
  live: boolean;
}

export interface ProposedFollowUp {
  id: string;
  cardId: string;
  constraint: string;
  live: boolean;
}

export interface CardsState {
  cards: ListenCard[];
  activeId: string;
  seq: number;
  proposals: ProposedCard[];
  followUps: ProposedFollowUp[];
  /** The last manual extraction found nothing. */
  noProblem: boolean;
}

export type CardsAction =
  | { type: 'new'; level: number }
  | { type: 'select'; id: string }
  | { type: 'raw'; text: string }
  | { type: 'appendRaw'; chunk: string }
  | { type: 'thinking'; text: string }
  | { type: 'statement'; text: string }
  | { type: 'title'; text: string }
  | { type: 'level'; level: number }
  | { type: 'addVariant'; constraint: string; cardId?: string }
  | { type: 'removeVariant'; index: number }
  | { type: 'hint'; cardId: string; hint: Omit<CardHint, 'variant'>; liveCalls: number }
  | { type: 'pick'; topic: Topic | null }
  | { type: 'reveal'; cardId: string; reveal: ListenRevealResponse }
  | { type: 'extracted'; problems: ExtractedProblem[]; followUps: ExtractedFollowUp[]; live: boolean }
  | { type: 'editProposal'; id: string; title?: string; statement?: string }
  | { type: 'acceptProposal'; id: string; activate: boolean; level: number }
  | { type: 'discardProposal'; id: string }
  | { type: 'acceptFollowUp'; id: string }
  | { type: 'discardFollowUp'; id: string }
  | { type: 'reset'; level: number };

const blankCard = (id: string, level: number): ListenCard => ({
  id,
  title: '',
  raw: '',
  statement: '',
  thinking: '',
  variants: [],
  level: clampLevel(level),
  hints: [],
  liveCalls: 0,
  pick: null,
  reveal: null,
});

export function initialCards(level: number): CardsState {
  return { cards: [blankCard('c1', level)], activeId: 'c1', seq: 0, proposals: [], followUps: [], noProblem: false };
}

// --- selectors ---------------------------------------------------------------

export const activeCard = (s: CardsState): ListenCard => s.cards.find((c) => c.id === s.activeId) ?? s.cards[0];

/** What hints are about: the clean statement when there is one, else the raw text. */
export const problemText = (c: ListenCard): string => c.statement.trim() || c.raw.trim();

/** A hint or a reveal happened: the level is locked. */
export const cardStarted = (c: ListenCard): boolean => c.hints.length > 0 || c.reveal !== null;

/** Nothing on it yet: "New problem" reuses it instead of stacking empties. */
export const cardPristine = (c: ListenCard): boolean =>
  !c.raw.trim() && !c.statement.trim() && !c.thinking.trim() && c.variants.length === 0 && !cardStarted(c);

/** The card is about a known problem: the topic watch may suggest a DIFFERENT one. */
export const cardEstablished = (c: ListenCard): boolean => !!c.statement.trim() || c.hints.length > 0;

export const topLevel = (c: ListenCard): ListenLevel | null => (c.hints.length ? c.hints[c.hints.length - 1].level : null);

/** Short label for a card tab. */
export function cardLabel(c: ListenCard, index: number): string {
  const t = c.title.trim();
  if (t) return t;
  const words = problemText(c).split(/\s+/).filter(Boolean);
  if (!words.length) return `Problem ${index + 1}`;
  const head = words.slice(0, 4).join(' ');
  return words.length > 4 ? `${head}…` : head;
}

/**
 * The cards an extraction may attribute follow-ups to. `skipRawOf`: the card
 * whose RAW text is the transcript being extracted; it only counts if it
 * already has a clean statement (otherwise the model would see the same mess
 * twice and call every problem in it a repeat).
 */
export function extractRefs(s: CardsState, skipRawOf?: string): { id: string; title: string; statement: string }[] {
  return s.cards
    .filter((c) => (c.id === skipRawOf ? !!c.statement.trim() : !!problemText(c)))
    .map((c) => ({ id: c.id, title: c.title, statement: problemText(c).slice(0, 1200) }));
}

/** Add a constraint to a variant list: trimmed, no repeats, at most MAX_VARIANTS (oldest dropped). */
export function withVariant(variants: readonly string[], constraint: string): string[] {
  const c = constraint.trim().replace(/\s+/g, ' ').slice(0, 300);
  if (!c) return [...variants];
  if (variants.some((v) => v.toLowerCase() === c.toLowerCase())) return [...variants];
  return [...variants, c].slice(-MAX_VARIANTS);
}

// --- reducer -------------------------------------------------------------------

const appendText = (prev: string, chunk: string) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${chunk}` : chunk);

function patchCard(s: CardsState, id: string, f: (c: ListenCard) => ListenCard): CardsState {
  return { ...s, cards: s.cards.map((c) => (c.id === id ? f(c) : c)) };
}

/** Card ids count cards only (c1, c2 …); proposals use the shared `seq`. */
const nextCardId = (s: CardsState) => `c${Math.max(0, ...s.cards.map((c) => Number(c.id.slice(1)) || 0)) + 1}`;

const patchActive = (s: CardsState, f: (c: ListenCard) => ListenCard) => patchCard(s, activeCard(s).id, f);

export function cardsReducer(s: CardsState, a: CardsAction): CardsState {
  switch (a.type) {
    case 'new': {
      const cur = activeCard(s);
      if (cardPristine(cur)) return patchActive(s, (c) => ({ ...c, level: clampLevel(a.level) }));
      const id = nextCardId(s);
      return { ...s, cards: [...s.cards, blankCard(id, a.level)], activeId: id, noProblem: false };
    }
    case 'select':
      return s.cards.some((c) => c.id === a.id) ? { ...s, activeId: a.id } : s;
    case 'raw':
      return { ...patchActive(s, (c) => ({ ...c, raw: a.text })), noProblem: false };
    case 'appendRaw':
      return a.chunk.trim() ? { ...patchActive(s, (c) => ({ ...c, raw: appendText(c.raw, a.chunk.trim()) })), noProblem: false } : s;
    case 'thinking':
      return patchActive(s, (c) => ({ ...c, thinking: a.text }));
    case 'statement':
      return patchActive(s, (c) => ({ ...c, statement: a.text }));
    case 'title':
      return patchActive(s, (c) => ({ ...c, title: a.text.slice(0, 80) }));
    case 'level':
      return patchActive(s, (c) => (cardStarted(c) ? c : { ...c, level: clampLevel(a.level) }));
    case 'addVariant': {
      const id = a.cardId ?? activeCard(s).id;
      return patchCard(s, id, (c) => ({ ...c, variants: withVariant(c.variants, a.constraint) }));
    }
    case 'removeVariant':
      return patchActive(s, (c) => ({ ...c, variants: c.variants.filter((_, i) => i !== a.index) }));
    case 'hint':
      return patchCard(s, a.cardId, (c) => ({
        ...c,
        hints: [...c.hints, { ...a.hint, variant: c.variants.length }],
        liveCalls: Math.max(c.liveCalls, a.liveCalls),
      }));
    case 'pick':
      return patchActive(s, (c) => (c.reveal ? c : { ...c, pick: a.topic }));
    case 'reveal':
      return patchCard(s, a.cardId, (c) => ({ ...c, reveal: a.reveal }));
    case 'extracted': {
      let seq = s.seq;
      const proposals = [...s.proposals];
      const known = [...s.cards.map((c) => ({ title: c.title, statement: problemText(c) })), ...proposals];
      for (const p of a.problems) {
        if (!p.statement.trim() || known.some((k) => isSameProblem(k, p))) continue;
        seq += 1;
        const next = { id: `p${seq}`, title: p.title, statement: p.statement, variants: p.variants.slice(0, MAX_VARIANTS), live: a.live };
        proposals.push(next);
        known.push(next);
      }
      const followUps = [...s.followUps];
      for (const f of a.followUps) {
        const card = s.cards.find((c) => c.id === f.cardId);
        if (!card || !f.constraint.trim()) continue;
        const dupe =
          card.variants.some((v) => v.toLowerCase() === f.constraint.trim().toLowerCase()) ||
          followUps.some((x) => x.cardId === f.cardId && x.constraint.toLowerCase() === f.constraint.trim().toLowerCase());
        if (dupe) continue;
        seq += 1;
        followUps.push({ id: `f${seq}`, cardId: f.cardId, constraint: f.constraint.trim(), live: a.live });
      }
      const nothing = a.problems.length === 0 && a.followUps.length === 0;
      return { ...s, seq, proposals, followUps, noProblem: !a.live && nothing };
    }
    case 'editProposal':
      return {
        ...s,
        proposals: s.proposals.map((p) =>
          p.id === a.id
            ? { ...p, title: a.title !== undefined ? a.title.slice(0, 80) : p.title, statement: a.statement ?? p.statement }
            : p
        ),
      };
    case 'acceptProposal': {
      const p = s.proposals.find((x) => x.id === a.id);
      if (!p || !p.statement.trim()) return s;
      const rest = { ...s, proposals: s.proposals.filter((x) => x.id !== a.id), noProblem: false };
      const cur = activeCard(s);
      // The card you are on has no clean problem yet: this proposal IS it.
      if (!cur.statement.trim() && !cardStarted(cur)) {
        return patchCard(rest, cur.id, (c) => ({
          ...c,
          title: p.title,
          statement: p.statement.trim(),
          variants: p.variants.reduce(withVariant, c.variants),
        }));
      }
      const id = nextCardId(s);
      const card = { ...blankCard(id, a.level), title: p.title, statement: p.statement.trim(), variants: p.variants.reduce(withVariant, [] as string[]) };
      return { ...rest, cards: [...rest.cards, card], activeId: a.activate ? id : s.activeId };
    }
    case 'discardProposal':
      return { ...s, proposals: s.proposals.filter((x) => x.id !== a.id) };
    case 'acceptFollowUp': {
      const f = s.followUps.find((x) => x.id === a.id);
      if (!f) return s;
      const rest = { ...s, followUps: s.followUps.filter((x) => x.id !== a.id) };
      return patchCard(rest, f.cardId, (c) => ({ ...c, variants: withVariant(c.variants, f.constraint) }));
    }
    case 'discardFollowUp':
      return { ...s, followUps: s.followUps.filter((x) => x.id !== a.id) };
    case 'reset':
      return initialCards(a.level);
  }
}
