// =============================================================================
// pick-prefs — what the player lets the grind hand them. Pure, shared.
// =============================================================================
// Persisted server-side (settings key PICK_PREFS_KEY) and applied at EVERY place
// a problem is picked for the player (grind sittings, Today's problem steps,
// "Just grind", the coding mock's problem):
//
//   difficulties     which of easy / medium / hard Grinding patterns may serve.
//                    "Mediums only" = ['medium']. The scheduler's ladder still
//                    decides a difficulty; it is then clamped to the nearest
//                    allowed one.
//   patterns         every curriculum pattern is in exactly one state:
//                      grinding  — known; these feed the daily mediums.
//                      learning  — one (at most two) at a time: lesson first,
//                                  then EASY problems only, one extra item a
//                                  session, until "Ready to grind this one?".
//                      later     — never served, but visible, so it can be
//                                  promoted to learning when the player is ready.
//   includeReviews   false = fresh only: spaced-repetition re-serves are held
//                    back (they stay queued, nothing is lost).
//
// The UI never offers 'expert' on its own: it rides along with 'hard'.

import { DIFFICULTIES, TOPICS, type Difficulty, type Topic } from './types.js';

export const PICK_PREFS_KEY = 'grind.prefs';

/** The difficulties the filter offers (expert follows hard). */
export const FILTER_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type FilterDifficulty = (typeof FILTER_DIFFICULTIES)[number];

export const PATTERN_STATES = ['grinding', 'learning', 'later'] as const;
export type PatternState = (typeof PATTERN_STATES)[number];

/** At most this many patterns may be in Learning at once. */
export const MAX_LEARNING = 2;

export interface PickPrefs {
  difficulties: FilterDifficulty[];
  patterns: Record<Topic, PatternState>;
  includeReviews: boolean;
}

/**
 * Interview frequency: the order to LEARN patterns in. Core first, then
 * "next", then graphs/topological sort and backtracking, DP late, bit
 * manipulation last. Every topic appears exactly once.
 */
export const LEARN_ORDER: readonly Topic[] = [
  'arrays',
  'hashing',
  'two-pointer',
  'sliding-window',
  'stack',
  'binary-search',
  'trees',
  'bfs-dfs',
  'heap',
  'intervals',
  'graphs',
  'backtracking',
  'linked-list',
  'greedy',
  'trie',
  'math',
  'dynamic-programming',
  'bit-manipulation',
];

/** "Comfortable on most core": the first tier of Grinding. */
export const CORE_TOPICS: readonly Topic[] = ['arrays', 'hashing', 'two-pointer', 'sliding-window', 'stack', 'binary-search'];
/** "Semi-comfortable on next": Grinding, served a bit more often than core. */
export const NEXT_TOPICS: readonly Topic[] = ['trees', 'bfs-dfs', 'heap', 'intervals'];
/** Patterns that start in Later and are suggested to learn only once nothing else is left. */
export const DEFAULT_LATER: readonly Topic[] = ['dynamic-programming', 'bit-manipulation'];

/** Every pattern in one state (handy for "nothing filtered" setups). */
export const allIn = (s: PatternState): Record<Topic, PatternState> =>
  Object.fromEntries(TOPICS.map((t) => [t, s])) as Record<Topic, PatternState>;

/**
 * The starting states, from the player's own assessment ("comfortable on most
 * core, semi-comfortable on next"): core + next are Grinding, Learning starts
 * empty (the app suggests graphs, then backtracking), everything else — DP and
 * bit manipulation included — is Later.
 */
export const DEFAULT_PICK_PREFS: PickPrefs = {
  difficulties: [...FILTER_DIFFICULTIES],
  patterns: {
    ...allIn('later'),
    ...(Object.fromEntries([...CORE_TOPICS, ...NEXT_TOPICS].map((t) => [t, 'grinding'])) as Partial<
      Record<Topic, PatternState>
    >),
  },
  includeReviews: true,
};

/** Per-topic history: different problems tried, and how many passed on the first submit. */
export interface TopicHistory {
  tried: number;
  firstTryPassed: number;
}

/** A shaky pattern: 3+ different problems tried and under half passed first try. */
export const SHAKY_MIN_TRIED = 3;
export const SHAKY_MAX_RATE = 0.5;
export function isShaky(h: TopicHistory | undefined): boolean {
  return !!h && h.tried >= SHAKY_MIN_TRIED && h.firstTryPassed / h.tried < SHAKY_MAX_RATE;
}

/**
 * How much more often a Grinding pattern should come up, as a score bonus the
 * scheduler adds: "next" patterns a bit more than core, and any pattern whose
 * first-try history is shaky a bit more again. 0 for everything else.
 */
export function grindWeight(topic: Topic, history?: TopicHistory): number {
  let w = NEXT_TOPICS.includes(topic) ? 0.3 : 0;
  if (isShaky(history)) w += 0.3;
  return w;
}

/** The next pattern to learn: the first in LEARN_ORDER still in Later (DP/bit only once nothing else is left). */
export function suggestNextToLearn(patterns: Record<Topic, PatternState>): Topic | null {
  const later = LEARN_ORDER.filter((t) => patterns[t] === 'later');
  return later.find((t) => !DEFAULT_LATER.includes(t)) ?? later[0] ?? null;
}

const isFilterDifficulty = (v: unknown): v is FilterDifficulty =>
  typeof v === 'string' && (FILTER_DIFFICULTIES as readonly string[]).includes(v);
const isTopic = (v: unknown): v is Topic => typeof v === 'string' && (TOPICS as readonly string[]).includes(v);
const isState = (v: unknown): v is PatternState =>
  typeof v === 'string' && (PATTERN_STATES as readonly string[]).includes(v);

/** An error message for an untrusted (partial) value, or null when it is acceptable. */
export function validatePickPrefs(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'pickPrefs must be an object';
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!['difficulties', 'patterns', 'includeReviews'].includes(k)) return `pickPrefs: unknown field "${k}"`;
  }
  if (r.difficulties !== undefined) {
    if (!Array.isArray(r.difficulties) || !r.difficulties.every(isFilterDifficulty)) {
      return `pickPrefs.difficulties must be a list of: ${FILTER_DIFFICULTIES.join(', ')}`;
    }
    if (r.difficulties.length === 0) return 'pickPrefs.difficulties: pick at least one difficulty';
  }
  if (r.patterns !== undefined) {
    if (!r.patterns || typeof r.patterns !== 'object' || Array.isArray(r.patterns)) {
      return 'pickPrefs.patterns must be an object of pattern -> grinding | learning | later';
    }
    for (const [k, v] of Object.entries(r.patterns as Record<string, unknown>)) {
      if (!isTopic(k)) return `pickPrefs.patterns: unknown pattern "${k}"`;
      if (!isState(v)) return `pickPrefs.patterns.${k} must be one of: ${PATTERN_STATES.join(', ')}`;
    }
  }
  if (r.includeReviews !== undefined && typeof r.includeReviews !== 'boolean') {
    return 'pickPrefs.includeReviews must be true or false';
  }
  return null;
}

/** Checks on the MERGED result (after a partial update is applied). */
export function validateMergedPickPrefs(p: PickPrefs): string | null {
  if (!TOPICS.some((t) => p.patterns[t] === 'grinding')) return 'Keep at least one pattern in Grinding';
  if (TOPICS.filter((t) => p.patterns[t] === 'learning').length > MAX_LEARNING) {
    return `Learn at most ${MAX_LEARNING} patterns at a time`;
  }
  return null;
}

/**
 * Merge a raw value over `base` WITHOUT repairing it — what a PUT would store,
 * so validateMergedPickPrefs can refuse it instead of silently fixing it.
 */
export function mergePickPrefs(raw: unknown, base: PickPrefs): PickPrefs {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const patterns = { ...base.patterns };
  if (r.patterns && typeof r.patterns === 'object' && !Array.isArray(r.patterns)) {
    for (const [k, v] of Object.entries(r.patterns as Record<string, unknown>)) {
      if (isTopic(k) && isState(v)) patterns[k] = v;
    }
  }
  const diffs = Array.isArray(r.difficulties)
    ? FILTER_DIFFICULTIES.filter((d) => (r.difficulties as unknown[]).includes(d))
    : base.difficulties;
  return {
    difficulties: [...diffs],
    patterns,
    includeReviews: typeof r.includeReviews === 'boolean' ? r.includeReviews : base.includeReviews,
  };
}

/** Whatever was stored (or nothing) → a complete, safe PickPrefs over `base`. Never throws. */
export function normalizePickPrefs(raw: unknown, base: PickPrefs = DEFAULT_PICK_PREFS): PickPrefs {
  const m = mergePickPrefs(raw, base);
  const patterns = m.patterns;
  // Never leave nothing to grind: fall back to the base's grinding set.
  if (!TOPICS.some((t) => patterns[t] === 'grinding')) {
    for (const t of TOPICS) if (base.patterns[t] === 'grinding') patterns[t] = 'grinding';
    if (!TOPICS.some((t) => patterns[t] === 'grinding')) patterns.arrays = 'grinding';
  }
  // Too many learning: keep the first MAX_LEARNING by LEARN_ORDER, park the rest.
  const learning = LEARN_ORDER.filter((t) => patterns[t] === 'learning');
  for (const t of learning.slice(MAX_LEARNING)) patterns[t] = 'later';
  return {
    difficulties: m.difficulties.length ? m.difficulties : [...FILTER_DIFFICULTIES],
    patterns,
    includeReviews: m.includeReviews,
  };
}

/** The filter group a difficulty belongs to ('expert' counts as 'hard'). */
const groupOf = (d: Difficulty): FilterDifficulty => (d === 'expert' ? 'hard' : (d as FilterDifficulty));

export function difficultyAllowed(prefs: PickPrefs, d: Difficulty): boolean {
  return prefs.difficulties.includes(groupOf(d));
}

export const stateOf = (prefs: PickPrefs, t: string): PatternState =>
  isTopic(t) ? (prefs.patterns[t] ?? 'later') : 'later';

/** Any pattern that may be served at all (Grinding or Learning). Later never is. */
export function topicAllowed(prefs: PickPrefs, t: string): boolean {
  return stateOf(prefs, t) !== 'later';
}

/** The Grinding patterns, in curriculum order. Never empty. */
export function grindingTopics(prefs: PickPrefs): Topic[] {
  const out = TOPICS.filter((t) => prefs.patterns[t] === 'grinding');
  return out.length ? out : ['arrays'];
}

/** The Learning patterns, in learn order (0-2). */
export function learningTopics(prefs: PickPrefs): Topic[] {
  return LEARN_ORDER.filter((t) => prefs.patterns[t] === 'learning');
}

/** The Later patterns, in learn order. */
export function laterTopics(prefs: PickPrefs): Topic[] {
  return LEARN_ORDER.filter((t) => prefs.patterns[t] === 'later');
}

/**
 * The nearest allowed difficulty to the one the ladder asked for. Ties go UP
 * (a medium asked for under "easy + hard" serves hard): the filter is usually
 * set to push the player, not to rest them.
 */
export function clampDifficulty(prefs: PickPrefs, d: Difficulty): Difficulty {
  if (difficultyAllowed(prefs, d)) return d;
  const idx = DIFFICULTIES.indexOf(d);
  let best: Difficulty | null = null;
  let bestDist = Infinity;
  for (const cand of FILTER_DIFFICULTIES) {
    if (!prefs.difficulties.includes(cand)) continue;
    const dist = Math.abs(DIFFICULTIES.indexOf(cand) - idx);
    if (dist < bestDist || (dist === bestDist && DIFFICULTIES.indexOf(cand) > idx)) {
      best = cand;
      bestDist = dist;
    }
  }
  return best ?? d;
}

/** The difficulty a topic is actually served at: Learning is always easy; Grinding is clamped by the filter. */
export function difficultyFor(prefs: PickPrefs, topic: Topic, ladder: Difficulty): Difficulty {
  return stateOf(prefs, topic) === 'learning' ? 'easy' : clampDifficulty(prefs, ladder);
}

/** "Ready to grind this one?": 3 of the last 4 different easies passed on the first submit, no hints. */
export const GRADUATE_WINDOW = 4;
export const GRADUATE_NEED = 3;
export function readyToGraduate(firstTries: boolean[]): boolean {
  return firstTries.slice(-GRADUATE_WINDOW).filter(Boolean).length >= GRADUATE_NEED;
}

const DIFF_WORD: Record<FilterDifficulty, string> = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
export const topicWords = (t: string) => t.replace(/-/g, ' ');

/** One line for the UI: "Mediums only · grinding 6 · learning bfs dfs · 10 later · fresh only". */
export function describePickPrefs(prefs: PickPrefs): string {
  const d = prefs.difficulties;
  const diff =
    d.length === FILTER_DIFFICULTIES.length
      ? 'All difficulties'
      : d.length === 1
        ? `${DIFF_WORD[d[0]]}s only`
        : d.map((x) => DIFF_WORD[x]).join(' + ');
  const parts = [diff, `grinding ${grindingTopics(prefs).length}`];
  const learning = learningTopics(prefs);
  if (learning.length) parts.push(`learning ${learning.map(topicWords).join(', ')}`);
  const later = laterTopics(prefs).length;
  if (later) parts.push(`${later} later`);
  parts.push(prefs.includeReviews ? 'reviews on' : 'fresh only');
  return parts.join(' · ');
}
