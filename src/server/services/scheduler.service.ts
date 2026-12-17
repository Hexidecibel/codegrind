// =============================================================================
// scheduler.service — deterministic, free, per-problem intent picker + skill tree
// =============================================================================
// Given per-topic skill state (spaced repetition) and derived mastery, this
// emits a SchedulerIntent { kind, topic, difficulty, ... } for the NEXT problem.
// No LLM calls — this is the cheap "coach brain" that runs every problem. The
// session planner (llm.service.planSession) only nudges it via `plan.focus`.

import {
  TOPICS,
  type Topic,
  type Difficulty,
  type SchedulerIntentKind,
  type SessionPlan,
} from '../../shared/types.js';
import type { Language } from '../../shared/languages.js';
import {
  getSkillState,
  getCleanSolvesByTopic,
  getBankTitles,
  getRecentSolvedProblem,
  getProblem,
  findUnusedProblem,
  getEasyExposure,
  getFilteredDueReview,
  getPickPrefs,
  getTopicHistory,
  type SkillRow,
} from './db.js';
import {
  clampDifficulty,
  difficultyAllowed,
  difficultyFor,
  grindWeight,
  grindingTopics,
  learningTopics,
  stateOf,
  type PickPrefs,
  type TopicHistory,
} from '../../shared/pick-prefs.js';
import { pickBreadth } from './breadth.compute.js';
import {
  PREREQS,
  ROOT_TOPICS,
  FOUNDATIONAL_START,
  UNLOCK_TIER,
  WEAK_SCORE,
  easierDifficulty,
  emptyCleanSolves,
  levelAtLeast,
  tierProgress,
  type TierProgress,
} from './curriculum.js';
import { dailyFocusBias, missFocusBias } from './today.compute.js';

// -----------------------------------------------------------------------------
// Intent — what the scheduler decides to serve next.
// -----------------------------------------------------------------------------
export interface SchedulerIntent {
  kind: SchedulerIntentKind;
  /**
   * The language to serve in. Carried ON the intent rather than passed
   * alongside it, so `getAdaptiveProblem(intent)` cannot be handed a language
   * that disagrees with the state the intent was computed from.
   */
  language: Language;
  topic: Topic;
  difficulty: Difficulty;
  /** Short human "why this one" string, surfaced to the player. */
  rationale: string;
  /** For `variation`: the solved problem this drills a fresh shape of. */
  variationOfProblemId?: string;
  /** Titles the generator must not reuse (variation/level-up/new-pattern). */
  avoidTitles?: string[];
  /** For `review`: the exact problem to re-serve cold (retrieval loop). */
  reviewProblemId?: string;
}

export interface NextIntentOpts {
  /**
   * REQUIRED and non-defaulted: everything below reads language-partitioned
   * state (skill rows, tier credits, the bank, the review queue), so a missing
   * language here has to be a compile error rather than a quiet default that
   * schedules a Python sitting off the JavaScript ladder.
   */
  language: Language;
  plan?: SessionPlan;
  /** Topic just served — the scheduler avoids repeating it back-to-back. */
  avoidTopic?: string;
  /**
   * The last daily debrief's tomorrowFocus topics (today.service.dailyFocus).
   * A light lean — see today.compute.DAILY_FOCUS_BIAS.
   */
  dailyFocus?: readonly string[];
  /**
   * Topics missed TODAY in Recognize or on a drill card (today.service.
   * todayMissTopics). A smaller lean — see today.compute.MISS_FOCUS_BIAS.
   */
  missFocus?: readonly string[];
  /**
   * Whether a due review may be served on this pick (grind's per-sitting cap,
   * see reviewAllowed). Omitted = true: only grind sittings carry the cap.
   */
  allowReview?: boolean;
  /**
   * Whether this pick is a sprinkle slot (grind's sprinkle cadence, see
   * sprinkleDue). Omitted = false: only grind sittings sprinkle.
   */
  allowSprinkle?: boolean;
  /**
   * The player's pick prefs (difficulty filter, pattern states, reviews on/off).
   * Omitted = read from settings: EVERY pick goes through them.
   */
  prefs?: PickPrefs;
  /**
   * Topics served earlier in this sitting, oldest first. The last one is never
   * served again back-to-back; the ones before it are penalised (interleaving).
   */
  recentTopics?: readonly string[];
}

/**
 * Grind's review cap: at most ONE review per this many problems served in a
 * sitting. A due review used to outrank everything, so a sitting with a long
 * queue was nothing but reviews — the same handful of problems, every day.
 */
export const REVIEW_CAP_WINDOW = 3;

/**
 * May the next pick in a sitting be a due review? `served` is how many problems
 * the sitting has served so far; `lastReviewServed` is the `served` count at
 * which its last review went out (null = none yet). Allowed when no review has
 * been served, or when at least REVIEW_CAP_WINDOW - 1 non-review problems have
 * gone out since the last one: R, x, x, R, x, x, …  A review that has to wait
 * is not snoozed — it stays due and comes up once the window opens.
 */
export function reviewAllowed(served: number, lastReviewServed: number | null): boolean {
  if (lastReviewServed === null) return true;
  return served - lastReviewServed >= REVIEW_CAP_WINDOW - 1;
}

/**
 * Grind's sprinkle cadence: one problem in every this-many served in a sitting
 * is an EASY the player has never seen, from the least-practised topic that has
 * one banked — variety and an easy win, outside the prerequisite gating.
 */
export const SPRINKLE_CADENCE = 4;

/**
 * Is the next pick in a sitting a sprinkle slot? Same counters as
 * reviewAllowed: `served` problems so far, the last sprinkle at position
 * `lastSprinkleServed` (1-based; null = none yet).
 *
 * The slots are FIXED: problems SPRINKLE_CADENCE, 2×, 3×, … of the sitting.
 * A sprinkle that loses its slot goes out on the next pick instead, and the
 * one after it still aims at the next fixed slot — so a slip does not push
 * the whole cadence back, and it stays one per SPRINKLE_CADENCE problems
 * even in a sitting full of reviews. Never two in a row, whatever slipped.
 *
 * The ORDER at a pick (routes/session.ts → nextIntent) is:
 *   breadth slot  >  due review (under the cap)  >  sprinkle  >  normal.
 * A review wins a tie, so the sprinkle cannot starve reviews; and since a
 * review cannot go out twice in a row under REVIEW_CAP_WINDOW, a sprinkle
 * slips by one problem at most (two if the day's breadth slot lands there too).
 */
export function sprinkleDue(served: number, lastSprinkleServed: number | null): boolean {
  if (lastSprinkleServed === null) return served + 1 >= SPRINKLE_CADENCE;
  if (served - lastSprinkleServed < 1) return false; // never back to back
  const nextSlot = (Math.floor(lastSprinkleServed / SPRINKLE_CADENCE) + 1) * SPRINKLE_CADENCE;
  return served + 1 >= nextSlot;
}

// -----------------------------------------------------------------------------
// Skill tree — the prerequisite DAG and the tier ladder now live in
// ./curriculum.js so the Study ordering can import them without pulling in this
// module's `db.js` dependency. Re-exported here so existing importers of
// scheduler.service keep working unchanged.
// -----------------------------------------------------------------------------
export {
  PREREQS,
  ROOT_TOPICS,
  FOUNDATIONAL_START,
  UNLOCK_TIER,
  TIER_REQUIREMENT,
  WEAK_SCORE,
} from './curriculum.js';

// -----------------------------------------------------------------------------
// Per-topic view — skill row + derived tier/staleness, one per TOPIC.
// -----------------------------------------------------------------------------
export interface TopicView {
  topic: Topic;
  attempts: number;
  solved: number;
  /** Display ordinal, 0..1 — see curriculum.masteryScore. */
  mastery: number;
  /** The whole tier picture: level, next tier, credits banked toward it. */
  tier: TierProgress;
  /** The difficulty to serve = the tier being worked on (derived, not stored). */
  currentDifficulty: Difficulty;
  box: number;
  streak: number;
  lastResult: SkillRow['lastResult'];
  lastSeenAt: string | null;
  dueAt: string | null;
  overdue: boolean;
  staleDays: number;
  failedLast: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function buildViews(language: Language): TopicView[] {
  const skill = new Map<Topic, SkillRow>();
  for (const s of getSkillState(language)) skill.set(s.topic, s);

  // The tier ladder's only input: distinct problems solved with zero hints.
  const clean = getCleanSolvesByTopic(language);

  const now = Date.now();

  return TOPICS.map((topic): TopicView => {
    const s = skill.get(topic);
    const tier = tierProgress(clean.get(topic) ?? emptyCleanSolves());

    const dueAt = s?.dueAt ?? null;
    const overdue = dueAt ? new Date(dueAt).getTime() <= now : false;
    const staleDays = s?.lastSeenAt
      ? (now - new Date(s.lastSeenAt).getTime()) / DAY_MS
      : Infinity;

    return {
      topic,
      attempts: s?.attempts ?? 0,
      solved: s?.solved ?? 0,
      mastery: tier.score,
      tier,
      // Derived, so the scheduler can never disagree with the tier the ladder
      // says you are on — the stored column is only a cache of this.
      currentDifficulty: tier.working,
      box: s?.box ?? 0,
      streak: s?.streak ?? 0,
      lastResult: s?.lastResult ?? null,
      lastSeenAt: s?.lastSeenAt ?? null,
      dueAt,
      overdue,
      staleDays,
      failedLast: s?.lastResult === 'failed',
    };
  });
}

// -----------------------------------------------------------------------------
// Seeded RNG — varied but not Math.random. Seed derived from live state so the
// pick feels fresh across problems yet stays a pure function of that seed.
// (Time is folded in so identical state on two different problems still varies.)
// -----------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seedFrom(views: TopicView[], avoidTopic?: string): number {
  let base = 0;
  for (const v of views) base = (base + v.attempts * 31 + v.solved * 17 + v.box * 7) | 0;
  base ^= avoidTopic ? hashString(avoidTopic) : 0;
  // Coarse time bucket (per 3s) keeps repeated calls fresh without being random.
  base ^= Math.floor(Date.now() / 3000);
  return base >>> 0;
}

// -----------------------------------------------------------------------------
// Candidate scoring
// -----------------------------------------------------------------------------
export interface Candidate {
  kind: SchedulerIntentKind;
  topic: Topic;
  difficulty: Difficulty;
  score: number;
  rationale: string;
}

/** Exported for the Phase F pick-bias test; pure given its views. */
export function buildCandidates(
  views: TopicView[],
  plan?: SessionPlan,
  dailyFocus?: readonly string[],
  missFocus?: readonly string[]
): Candidate[] {
  const focusBias = (topic: Topic, p?: SessionPlan): number =>
    (p?.focus?.includes(topic) ? 0.5 : 0) + dailyFocusBias(topic, dailyFocus) + missFocusBias(topic, missFocus);

  const out: Candidate[] = [];
  const byTopic = new Map<Topic, TopicView>();
  for (const v of views) byTopic.set(v.topic, v);

  const anyPracticed = views.some((v) => v.attempts > 0);

  // Cold start: nothing practiced → warm up on a foundational root at easy.
  if (!anyPracticed) {
    for (const t of ROOT_TOPICS) {
      out.push({
        kind: 'warm-up',
        topic: t,
        difficulty: 'easy',
        score: (t === FOUNDATIONAL_START ? 1.0 : 0.6) + focusBias(t, plan),
        rationale:
          t === FOUNDATIONAL_START
            ? 'Starting with the fundamentals to get warmed up.'
            : `Warming up on ${t} fundamentals.`,
      });
    }
    return out;
  }

  for (const v of views) {
    const staleBoost = Number.isFinite(v.staleDays) ? Math.min(v.staleDays / 14, 0.6) : 0.3;

    // warm-up — a solid, known topic to get into flow (opener-ish). Served one
    // tier below the one being worked on, floored at easy: a warm-up is meant
    // to be comfortable, and "comfortable" moves up the ladder with you.
    if (v.attempts > 0 && v.mastery >= WEAK_SCORE) {
      out.push({
        kind: 'warm-up',
        topic: v.topic,
        difficulty: easierDifficulty(v.currentDifficulty),
        score: 0.3 + v.mastery * 0.4 + focusBias(v.topic, plan),
        rationale: `Warming up on ${v.topic}, one of your stronger areas.`,
      });
    }

    // reinforce — weak / failed-last / overdue topic (spaced repetition).
    if (v.attempts > 0 && (v.mastery < WEAK_SCORE || v.failedLast || v.overdue)) {
      let reason = 'it is one of your weaker areas';
      if (v.failedLast) reason = 'you missed it last time';
      else if (v.overdue) reason = 'it is due for review';
      out.push({
        kind: 'reinforce',
        topic: v.topic,
        difficulty: v.currentDifficulty,
        score:
          0.8 +
          (1 - v.mastery) * 1.2 +
          (v.failedLast ? 0.8 : 0) +
          (v.overdue ? 0.5 : 0) +
          staleBoost * 0.3 +
          focusBias(v.topic, plan),
        rationale: `Reinforcing ${v.topic} — ${reason}.`,
      });
    }

    // variation — same technique as a recently-solved problem, new shape.
    if (v.lastResult === 'solved' || v.lastResult === 'solved-hinted') {
      out.push({
        kind: 'variation',
        topic: v.topic,
        difficulty: v.currentDifficulty,
        score: 0.6 + v.mastery * 0.3 + Math.max(0, 0.4 - v.staleDays * 0.1) + focusBias(v.topic, plan),
        rationale: `A fresh ${v.topic} variation to drill the same technique in a new shape.`,
      });
    }

    // level-up — a tier was just completed and nothing has been banked at the
    // next one yet. THE TIER RULE, not a score: `v.tier.level` only moves on
    // TIER_REQUIREMENT distinct hint-free solves, so this cannot be triggered by
    // re-submitting a solution that already passes. It stops firing at the top
    // of the ladder (`next === null`) — but reinforce/variation keep serving
    // that tier forever, so there is always a next problem.
    if (v.tier.level !== 'none' && v.tier.next !== null && v.tier.towardNext === 0) {
      const nd = v.tier.next;
      out.push({
        kind: 'level-up',
        topic: v.topic,
        difficulty: nd,
        score: 0.7 + v.mastery * 0.6 + v.streak * 0.05 + focusBias(v.topic, plan),
        rationale: `You cleared the ${v.tier.level} tier on ${v.topic} — stepping it up to ${nd}.`,
      });
    }
  }

  // new-pattern — an unattempted topic with ≥1 prerequisite at the unlock tier.
  const atUnlockTier = (t: Topic): boolean =>
    levelAtLeast(byTopic.get(t)?.tier.level ?? 'none', UNLOCK_TIER);

  for (const v of views) {
    if (v.attempts > 0) continue;
    const prereqs = PREREQS[v.topic];
    if (prereqs.length === 0) {
      // Roots have no prerequisites, so they are unlocked from the very start —
      // but nothing else can reach them once the grind is under way. Cold-start
      // only fires while NOTHING has been practiced, and warm-up/reinforce both
      // require attempts > 0. Without this branch an untouched root (hashing,
      // math, bit-manipulation) is unreachable forever.
      out.push({
        kind: 'new-pattern',
        topic: v.topic,
        difficulty: 'easy',
        score: 0.75 + focusBias(v.topic, plan),
        rationale: `New pattern: ${v.topic} — a foundational topic you haven't touched yet.`,
      });
      continue;
    }
    const readyPrereq = prereqs.find(atUnlockTier);
    if (!readyPrereq) continue;
    out.push({
      kind: 'new-pattern',
      topic: v.topic,
      difficulty: 'easy',
      score: 0.75 + focusBias(v.topic, plan),
      rationale: `New pattern: ${v.topic}, now that you've got ${readyPrereq} down.`,
    });
  }

  return out;
}

// -----------------------------------------------------------------------------
// Selection — weighted-random among the top candidates (fresh but directed).
// -----------------------------------------------------------------------------
function pickWeighted(cands: Candidate[], rng: () => number): Candidate {
  const sorted = [...cands].sort((a, b) => b.score - a.score);
  const pool = sorted.slice(0, Math.min(4, sorted.length));
  const total = pool.reduce((s, c) => s + Math.max(c.score, 0.01), 0);
  let r = rng() * total;
  for (const c of pool) {
    r -= Math.max(c.score, 0.01);
    if (r <= 0) return c;
  }
  return pool[0];
}

function toIntent(language: Language, c: Candidate): SchedulerIntent {
  const intent: SchedulerIntent = {
    kind: c.kind,
    language,
    topic: c.topic,
    difficulty: c.difficulty,
    rationale: c.rationale,
  };
  if (c.kind === 'variation' || c.kind === 'level-up' || c.kind === 'new-pattern') {
    const titles = getBankTitles(language, c.topic);
    if (titles.length) intent.avoidTitles = titles;
  }
  if (c.kind === 'variation') {
    const seed = getRecentSolvedProblem(language, c.topic);
    if (seed) intent.variationOfProblemId = seed.id;
  }
  return intent;
}

/**
 * Decide the next problem's intent from live skill state. Deterministic given a
 * seed; the seed folds in live state + a coarse time bucket so it feels fresh.
 */
export function nextIntent(opts: NextIntentOpts): SchedulerIntent {
  const { language } = opts;
  const prefs = opts.prefs ?? getPickPrefs();
  const recent = recentOf(opts);

  // Retrieval loop: a due review item outranks normal scheduling — re-serve it
  // cold — unless the sitting's review cap says this slot is not a review's
  // (reviewAllowed), or the player is on "fresh only", or it is on a pattern /
  // difficulty they filtered out. (A review the player skipped is no longer
  // due: the /next route snoozes it before calling this.)
  const due = opts.allowReview === false ? null : getFilteredDueReview(language, prefs);
  if (due) {
    const p = getProblem(due.problemId);
    if (p) return reviewIntent(p, due.reason);
    // Problem vanished (deleted) — fall through to normal scheduling.
  }

  // Grind's sprinkle slot (sprinkleDue): a Learning pattern's easy, or else an
  // unseen easy from a quiet Grinding pattern (only when easies are allowed).
  if (opts.allowSprinkle && (learningTopics(prefs).length || difficultyAllowed(prefs, 'easy'))) {
    return sprinkleIntent(language, opts.avoidTopic, prefs);
  }

  const views = buildViews(language);
  const candidates = shapeCandidates(
    withGrindingFallback(buildCandidates(views, opts.plan, opts.dailyFocus, opts.missFocus), views, prefs),
    prefs,
    recent,
    getTopicHistory(language)
  );

  if (candidates.length === 0) {
    // Absolute fallback — should only happen with a corrupt/empty tree.
    const topic = grindingTopics(prefs).find((t) => t !== recent[recent.length - 1]) ?? grindingTopics(prefs)[0];
    return {
      kind: 'warm-up',
      language,
      topic,
      difficulty: clampDifficulty(prefs, 'easy'),
      rationale: `Warming up on ${topicWords(topic)}.`,
    };
  }

  const rng = mulberry32(seedFrom(views, opts.avoidTopic));
  return toIntent(language, pickWeighted(candidates, rng));
}

/** avoidTopic + recentTopics folded into one oldest-first list. */
function recentOf(opts: NextIntentOpts): string[] {
  const recent = [...(opts.recentTopics ?? [])];
  if (opts.avoidTopic && recent[recent.length - 1] !== opts.avoidTopic) recent.push(opts.avoidTopic);
  return recent;
}

const REVIEW_WHY: Record<string, string> = {
  failed: 'you missed it last time',
  hinted: 'you needed a hint last time',
};

/** A labelled review: "Review — why it came back". The kind is always 'review'. */
export function reviewIntent(
  p: { id: string; language: Language; topic: Topic; difficulty: Difficulty },
  reason: string
): SchedulerIntent {
  return {
    kind: 'review',
    // From the PROBLEM: it is the one telling the truth about which harness can run it.
    language: p.language,
    topic: p.topic,
    difficulty: p.difficulty,
    rationale: `Review — ${REVIEW_WHY[reason] ?? 'it is due again'}. Solve it cold, no hints.`,
    reviewProblemId: p.id,
  };
}

/**
 * Every Grinding pattern gets at least one candidate, prerequisites or not: the
 * player SAID they know it. One without a candidate from the ladder is served
 * as a reinforce (practised) or a new pattern (never touched).
 */
function withGrindingFallback(cands: Candidate[], views: TopicView[], prefs: PickPrefs): Candidate[] {
  const have = new Set(cands.map((c) => c.topic));
  const out = [...cands];
  for (const v of views) {
    if (have.has(v.topic) || prefs.patterns[v.topic] !== 'grinding') continue;
    out.push({
      kind: v.attempts > 0 ? 'reinforce' : 'new-pattern',
      topic: v.topic,
      difficulty: v.currentDifficulty,
      score: 0.9,
      rationale: `More ${topicWords(v.topic)}, one of the patterns you are grinding.`,
    });
  }
  return out;
}

/** Scores are capped here so one weak pattern cannot own the top-4 pool. */
export const SCORE_CAP = 1.6;
/** Penalty for each time a topic was served in the last RECENT_WINDOW picks. */
export const RECENT_PENALTY = 0.6;
export const RECENT_WINDOW = 3;

/**
 * Pure: candidates → what may actually be picked, under the player's prefs.
 *   - only Grinding patterns (Learning ones come through the sprinkle slot at
 *     easy; Later ones never);
 *   - difficulty clamped to the filter;
 *   - weakness weighting kept but CAPPED, then the player's own weighting
 *     added ("next" patterns and shaky ones a bit more often);
 *   - the topic just served is dropped outright (never back-to-back, unless it
 *     is the only one left), and topics from the few picks before it are
 *     penalised, so a sitting interleaves.
 */
export function shapeCandidates(
  cands: readonly Candidate[],
  prefs: PickPrefs,
  recentTopics: readonly string[] = [],
  history: Map<Topic, TopicHistory> = new Map()
): Candidate[] {
  let out = cands
    .filter((c) => stateOf(prefs, c.topic) === 'grinding')
    .map((c) => ({
      ...c,
      difficulty: clampDifficulty(prefs, c.difficulty),
      score: Math.min(c.score, SCORE_CAP) + grindWeight(c.topic, history.get(c.topic)),
    }));
  const last = recentTopics[recentTopics.length - 1];
  if (last) {
    const kept = out.filter((c) => c.topic !== last);
    if (kept.length) out = kept;
  }
  const window = recentTopics.slice(-RECENT_WINDOW);
  out = out.map((c) => {
    const n = window.filter((t) => t === c.topic).length;
    return n ? { ...c, score: Math.max(0.05, c.score - n * RECENT_PENALTY) } : c;
  });
  // One candidate per topic (its best): otherwise a topic with three kinds
  // takes three of the four slots in the weighted pool.
  const best = new Map<Topic, Candidate>();
  for (const c of out) {
    const prev = best.get(c.topic);
    if (!prev || c.score > prev.score) best.set(c.topic, c);
  }
  return [...best.values()];
}

/**
 * A pinned first problem (Learn's "Practice this →" → /grind?topic=…): the
 * best-scoring candidate the normal scorer would build for THAT topic, so the
 * kind/difficulty still follow the ladder. A topic the scorer has no candidate
 * for (locked, or a cold start on a non-root) is served as a new pattern at
 * easy. Never a review and never a sprinkle — the player asked for this topic.
 */
export function pinnedIntent(language: Language, topic: Topic, prefs: PickPrefs = getPickPrefs()): SchedulerIntent {
  const best = buildCandidates(buildViews(language))
    .filter((c) => c.topic === topic)
    .sort((a, b) => b.score - a.score)[0];
  const c: Candidate = best ?? {
    kind: 'new-pattern',
    topic,
    difficulty: 'easy',
    score: 1,
    rationale: `New pattern: ${topic.replace(/-/g, ' ')} — the one you picked to practise.`,
  };
  return toIntent(language, { ...c, difficulty: difficultyFor(prefs, topic, c.difficulty) });
}

/**
 * Phase H2 breadth floor: Problem 2 of the day is the least-seen topic in this
 * language (breadth.compute.pickBreadth), easy until one clean solve, then
 * medium. It outranks a due review on purpose — a review re-solve is the
 * warm-up's and never counts as Problem 2. Reuses an unused bank problem for the
 * slot when there is one (free); otherwise generates, gently, as a new pattern.
 */
export function breadthIntent(
  language: Language,
  avoidTopic?: string | null,
  prefs: PickPrefs = getPickPrefs()
): SchedulerIntent | null {
  // Breadth across the patterns the player is GRINDING only.
  const views = buildViews(language).filter((v) => prefs.patterns[v.topic] === 'grinding');
  const clean = getCleanSolvesByTopic(language);
  const pick = pickBreadth(
    views.map((v) => ({
      topic: v.topic,
      attempts: v.attempts,
      cleanSolves: Object.values(clean.get(v.topic) ?? emptyCleanSolves()).reduce((a, b) => a + b, 0),
    })),
    avoidTopic
  );
  if (!pick) return null;
  const difficulty = clampDifficulty(prefs, pick.difficulty);
  const banked = findUnusedProblem(language, pick.topic, difficulty);
  const kind: SchedulerIntentKind = banked || pick.attempts > 0 ? 'reinforce' : 'new-pattern';
  return toIntent(language, { kind, topic: pick.topic, difficulty, score: 1, rationale: pick.rationale });
}

// -----------------------------------------------------------------------------
// Sprinkle — an unseen easy from the least-practised topic, for variety.
// -----------------------------------------------------------------------------
interface SprinklePick {
  topic: Topic;
  /** True when the bank has an unused easy for it; false = must generate. */
  banked: boolean;
}

/**
 * The sprinkle's topic. Among topics with an unused (servable) EASY banked in
 * this language: fewest attempts first, then fewest easys already served (so
 * a sprinkle that was skipped without a submit does not pin the same topic),
 * then curriculum order. The topic just served is avoided unless it is the
 * only one. Prerequisite gating is ignored on purpose: these are easys, for
 * exposure. Only when NO topic has an unused easy does it fall back to the
 * least-attempted topic overall, to be generated — the bank is free and
 * instant, generation is neither.
 */
export function pickSprinkle(language: Language, avoidTopic?: string, prefs: PickPrefs = getPickPrefs()): SprinklePick {
  // A pattern being LEARNED takes the slot (one extra easy a sitting); with
  // none, a quiet Grinding pattern does. Later patterns never.
  const learning = learningTopics(prefs);
  const pool = learning.length ? new Set<Topic>(learning) : new Set<Topic>(grindingTopics(prefs));
  const views = buildViews(language).filter((v) => pool.has(v.topic));
  const exposure = getEasyExposure(language);
  const rank = (pool: TopicView[]): TopicView[] =>
    [...pool].sort(
      (a, b) =>
        a.attempts - b.attempts ||
        (exposure.get(a.topic)?.served ?? 0) - (exposure.get(b.topic)?.served ?? 0) ||
        TOPICS.indexOf(a.topic) - TOPICS.indexOf(b.topic)
    );
  const avoid = (pool: TopicView[]): TopicView[] => {
    const kept = pool.filter((v) => v.topic !== avoidTopic);
    return kept.length ? kept : pool;
  };
  const banked = views.filter((v) => (exposure.get(v.topic)?.unused ?? 0) > 0);
  if (banked.length) return { topic: rank(avoid(banked))[0].topic, banked: true };
  return { topic: rank(avoid(views))[0].topic, banked: false };
}

const topicWords = (t: Topic): string => t.replace(/-/g, ' ');

/** The sprinkle as an intent. `getAdaptiveProblem` serves it bank-first. */
export function sprinkleIntent(language: Language, avoidTopic?: string, prefs: PickPrefs = getPickPrefs()): SchedulerIntent {
  const pick = pickSprinkle(language, avoidTopic, prefs);
  const learning = prefs.patterns[pick.topic] === 'learning';
  const intent: SchedulerIntent = {
    kind: 'sprinkle',
    language,
    topic: pick.topic,
    difficulty: 'easy',
    rationale: learning
      ? `Learning ${topicWords(pick.topic)}: an easy one to build the pattern.`
      : `Something new: a quick easy from ${topicWords(pick.topic)} to keep things fresh.`,
  };
  if (!pick.banked) {
    const titles = getBankTitles(language, pick.topic);
    if (titles.length) intent.avoidTitles = titles;
  }
  return intent;
}

/** The per-topic views (tier score, last seen) — "Just grind" ranks over these. */
export function topicViews(language: Language): TopicView[] {
  return buildViews(language);
}

/**
 * The intent for one "Just grind" step (just-grind.compute): a FRESH problem on
 * the step's pattern — medium (clamped to the filter) for a Grinding step, easy
 * for a Learning one. Served bank-first like every other intent.
 */
export function justStepIntent(
  language: Language,
  topic: Topic,
  step: 'grind' | 'learn',
  prefs: PickPrefs,
  ordinal: number
): SchedulerIntent {
  const view = buildViews(language).find((v) => v.topic === topic);
  const difficulty: Difficulty = step === 'learn' ? 'easy' : clampDifficulty(prefs, 'medium');
  const banked = findUnusedProblem(language, topic, difficulty);
  const kind: SchedulerIntentKind = banked || (view?.attempts ?? 0) > 0 ? 'reinforce' : 'new-pattern';
  const words = topicWords(topic);
  const rationale =
    step === 'learn'
      ? `Learning ${words}: an easy one to build the pattern. No hints, predict first.`
      : ordinal === 0
        ? `A fresh ${difficulty} from ${words}, your weakest grinding pattern right now. No hints, predict first.`
        : `A fresh ${difficulty} from a different pattern: ${words}. No hints, predict first.`;
  return toIntent(language, { kind, topic, difficulty, score: 1, rationale });
}

/**
 * Best-effort short label for the LIKELY next problem, for a UI "up next" peek.
 * Does not commit — reuses candidate logic against current state.
 */
export function peekUpNext(opts: NextIntentOpts): string {
  // A due review takes priority in the real pick, so surface it in the peek too
  // — under the same cap, or the peek promises a review /next will not serve.
  const prefs = opts.prefs ?? getPickPrefs();
  if (opts.allowReview !== false && getFilteredDueReview(opts.language, prefs)) {
    return 'a review problem to solve cold';
  }
  // …then the sprinkle slot, exactly as nextIntent orders them.
  if (opts.allowSprinkle && (learningTopics(prefs).length || difficultyAllowed(prefs, 'easy'))) {
    const t = pickSprinkle(opts.language, opts.avoidTopic, prefs).topic;
    return stateOf(prefs, t) === 'learning'
      ? `learning ${topicWords(t)}: a quick easy`
      : `something new: a quick ${topicWords(t)} easy`;
  }
  const views = buildViews(opts.language);
  const candidates = shapeCandidates(
    withGrindingFallback(buildCandidates(views, opts.plan, opts.dailyFocus, opts.missFocus), views, prefs),
    prefs,
    recentOf(opts),
    getTopicHistory(opts.language)
  );
  if (candidates.length === 0) return 'more practice';
  const top = [...candidates].sort((a, b) => b.score - a.score)[0];
  switch (top.kind) {
    case 'variation':
      return `a ${top.topic} variation`;
    case 'level-up':
      return `${top.topic} stepped up to ${top.difficulty}`;
    case 'new-pattern':
      return `a new pattern: ${top.topic}`;
    case 'reinforce':
      return `more ${top.topic} to reinforce it`;
    default:
      return `a ${top.topic} warm-up`;
  }
}
