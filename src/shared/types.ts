// =============================================================================
// codegrind — shared API contract (single source of truth for client + server)
// =============================================================================
// The client depends on this file. Server-only fields (hidden tests, reference
// solution) live in ProblemRecord and are NEVER present on the player-safe
// `Problem` type that crosses the API boundary.

import type { Language } from './languages.js';
import type { PickPrefs } from './pick-prefs.js';

// -----------------------------------------------------------------------------
// Topics & difficulty
// -----------------------------------------------------------------------------
export const TOPICS = [
  'arrays',
  'hashing',
  'two-pointer',
  'sliding-window',
  'binary-search',
  'stack',
  'linked-list',
  'trees',
  'graphs',
  'bfs-dfs',
  'backtracking',
  'dynamic-programming',
  'greedy',
  'intervals',
  'heap',
  'trie',
  'bit-manipulation',
  'math',
] as const;
export type Topic = (typeof TOPICS)[number];

/**
 * The difficulty ladder, in ascending order. **The tuple order IS the ladder** —
 * `curriculum.DIFF_ORDER` is this tuple, and every escalation/step-down walks it.
 *
 * `expert` is the top rung: multi-technique composition, a non-obvious
 * reduction, constraints that force the optimal complexity. Difficulty is stored
 * as TEXT in every table, so adding a rung is purely additive — no migration —
 * and the `isDifficulty` guards read this tuple, so they accept it for free.
 */
export const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/**
 * A topic's position on the mastery ladder: the highest difficulty tier it has
 * **completed**, where completing a tier means TIER_REQUIREMENT *distinct*
 * problems solved at that difficulty with zero hints. `none` = hasn't completed
 * the easy tier yet.
 *
 * Tiers are cumulative: you cannot be `medium` without having completed `easy`.
 */
export const TIER_LEVELS = ['none', ...DIFFICULTIES] as const;
export type TierLevel = (typeof TIER_LEVELS)[number];

// -----------------------------------------------------------------------------
// Problem pieces
// -----------------------------------------------------------------------------
/** A worked example shown in the prompt (illustrative, human-readable). */
export interface Example {
  input: string;
  output: string;
  explanation?: string;
}

/**
 * A single machine-runnable test case. `args` is spread into the user's
 * exported function; `expected` is deep-equal compared to its return value.
 * Sample (visible) tests use this shape too — hidden tests are identical but
 * only ever exist server-side on ProblemRecord.
 */
export interface TestCase {
  name: string;
  args: unknown[];
  expected: unknown;
}

// -----------------------------------------------------------------------------
// Problem — player-safe view (what the API returns)
// -----------------------------------------------------------------------------
export interface Problem {
  id: string;
  /**
   * The language this problem's starter code, reference solution and — crucially
   * — its `expected` values were produced in. It travels with the problem so
   * `/api/run` and `/api/submit` never need to carry one: the server reads it
   * off the record, which is what makes running one language's source through
   * another's harness impossible rather than merely unlikely.
   */
  language: Language;
  title: string;
  /** Full problem statement in Markdown. */
  prompt: string;
  examples: Example[];
  constraints: string[];
  difficulty: Difficulty;
  topic: Topic;
  /** Algorithmic pattern the problem exercises (e.g. "two-pointer"). */
  pattern: string;
  /** JS starter code — an empty function with the expected signature. */
  starterCode: string;
  /** The exported function name the harness calls (parsed from the signature). */
  functionName: string;
  /** Visible sample tests only — hidden tests are never exposed. */
  sampleTests: TestCase[];
}

// -----------------------------------------------------------------------------
// Problem — full server-side record (bank storage; never sent to client)
// -----------------------------------------------------------------------------
export interface ProblemRecord extends Problem {
  hiddenTests: TestCase[];
  referenceSolution: string;
  /**
   * True when every `expected` value below was produced by actually RUNNING
   * `referenceSolution` in the sandbox, rather than authored by the model.
   *
   * The bank used to swallow a sandbox failure with a `console.warn` and store
   * the problem anyway. Survivable in JavaScript, where the model's hand-written
   * `expected` is usually right; fatal in Java, where a missing JDK image would
   * mint values that no real run can ever match — an unsolvable problem with no
   * signal that anything went wrong. So it is recorded, un-canonicalized
   * problems are never re-served from the bank, and for every language other
   * than JavaScript a canonicalization failure throws instead of degrading.
   */
  canonicalized: boolean;
  used: boolean;
  createdAt: string;
}

/** Strip server-only fields to produce the player-safe view. */
export function toPlayerProblem(p: ProblemRecord): Problem {
  const {
    hiddenTests: _h,
    referenceSolution: _r,
    canonicalized: _k,
    used: _u,
    createdAt: _c,
    ...safe
  } = p;
  void _h; void _r; void _k; void _u; void _c;
  return safe;
}

// -----------------------------------------------------------------------------
// Execution results
// -----------------------------------------------------------------------------
export interface TestResult {
  name: string;
  passed: boolean;
  /** JSON-stringified expected value (present unless hidden on failure). */
  expected?: string;
  /** JSON-stringified actual return value. */
  actual?: string;
  /** Captured error / stderr for this case, if any. */
  stderr?: string;
  /**
   * Anything the solution PRINTED while this case ran (`console.log`, and its
   * equivalent in every other language).
   *
   * It arrives as data because the sandbox's stdout is a single JSON document:
   * a stray print used to be written directly into that stream, the caller's
   * JSON.parse failed on the result, and perfectly correct code came back as an
   * unexplained `error` verdict. The runners now buffer it instead.
   */
  stdout?: string;
  /** Wall-clock time for this case in milliseconds. */
  timeMs: number;
}

export type Verdict =
  | 'accepted' // all tests passed
  | 'wrong_answer' // ran, but one or more tests produced the wrong result
  | 'runtime_error' // threw an exception
  | 'compile_error' // the source never parsed — no test was ever called
  | 'timeout' // killed by the sandbox timeout (e.g. infinite loop)
  | 'error'; // harness/sandbox failure (couldn't run at all)

/**
 * How far the sandbox got before it stopped.
 *
 * The distinction is what makes `compile_error` possible, and it exists because
 * the three languages express the same failure in three unrelated ways: a
 * JavaScript `SyntaxError` from parsing, a Python `IndentationError`, a javac
 * diagnostic with a line and column. All three mean "this never became runnable
 * code", which is a different thing to tell a learner than "your code ran and
 * got the wrong answer", and the runner is the only layer that can tell them
 * apart.
 */
export type RunPhase =
  | 'compile' // the source did not parse
  | 'load' // it parsed, but blew up (or defined nothing) while loading
  | 'run'; // the target function was actually called

export interface RunResult {
  results: TestResult[];
  passed: number;
  total: number;
  verdict: Verdict;
  /** Absent when the sandbox produced nothing at all (a kill, a crash). */
  phase?: RunPhase;
}

/** Submit uses the same execution shape as Run (hidden tests instead of sample). */
export type SubmitResult = RunResult;

// -----------------------------------------------------------------------------
// Coaching
// -----------------------------------------------------------------------------
export interface Complexity {
  /** The user's time & space complexity, e.g. "O(n^2) time, O(1) space". */
  yours: string;
  /** The optimal time & space complexity. */
  optimal: string;
}

/**
 * A range of the candidate's own submitted source. 1-based and inclusive — the
 * convention both editors' gutters already use, so no ±1 lives at the boundary.
 *
 * Resolved SERVER-SIDE from a quoted snippet, never taken from the model's line
 * number (see src/shared/code-lines.ts for why, and for the refuse-on-ambiguity
 * rule). An item with no anchor is normal and expected: an anchor is a bonus on
 * top of the note, never a precondition for showing it.
 */
export interface LineAnchor {
  startLine: number;
  endLine: number;
}

/**
 * One "what you missed" bullet.
 *
 * `note` is the ONLY guaranteed field, and that is the whole shape of the
 * degradation story: an item the coach could not tie to a line still reads
 * exactly as it did before this feature existed, and an item whose corrected
 * code we chose not to keep is still clickable-free plain prose.
 *
 * `fixId` is a HANDLE, not the fix. The corrected code is never serialized into
 * a coaching brief — it is assistance, and assistance is fetched from
 * POST /api/coaching/fix, which writes the reveal to the ledger first. Shipping
 * the text here and hiding it in the UI would make the gate theatre: it would
 * be sitting in devtools whether or not anyone clicked.
 */
export interface MissedItem {
  /** The bullet's prose. Always present; everything else is optional. */
  note: string;
  /** Lines of the submission this bullet is about, when the quote resolved. */
  anchor?: LineAnchor;
  /** Handle for POST /api/coaching/fix. Present only when a fix was generated. */
  fixId?: string;
}

export interface CoachingBrief {
  /** The user's approach, paraphrased back to them. */
  approach: string;
  /** What they missed, tied to specific failing test cases (and, when the coach
   * quoted a resolvable line, to specific lines of their submission). */
  missed: MissedItem[];
  /** The underlying pattern this problem tests. */
  pattern: string;
  /** How to recognize this pattern next time (interview-prep focus). */
  patternRecognition: string;
  complexity: Complexity;
  /** A short, direct "to get better" nudge. */
  improvement: string;
  /**
   * When the user submitted a pre-solve prediction, a short note comparing
   * predicted vs actual complexity/approach (calibration signal). Optional so
   * older clients / prediction-less submits are unaffected.
   */
  calibration?: string;
  /**
   * Structured recurring-failure tags chosen from MISTAKE_TAGS (empty when the
   * solution was clean). Aggregated into the mistake ledger.
   */
  mistakeTags?: string[];
}

// -----------------------------------------------------------------------------
// Retrieval loop — predict-before-solve + calibration
// -----------------------------------------------------------------------------
/** The user's pre-solve prediction, gated before the editor. Stored on the attempt. */
export interface Prediction {
  /** Intended approach in one line. */
  approach: string;
  /** Predicted time complexity, e.g. "O(n)". */
  predTime: string;
  /** Predicted space complexity, e.g. "O(1)". */
  predSpace: string;
  /** Self-rated confidence, 1 (guessing) to 5 (certain). */
  confidence: number;
}

// -----------------------------------------------------------------------------
// Mistake ledger — fixed tag vocabulary
// -----------------------------------------------------------------------------
/** The only tags the coach may emit for mistakeTags (closed vocabulary). */
export const MISTAKE_TAGS = [
  'off-by-one',
  'empty-input',
  'single-element',
  'duplicates',
  'negative-or-overflow',
  'wrong-data-structure',
  'brute-force-only',
  'complexity-misjudged',
  'runtime-error',
  'syntax-error',
  'edge-case-missed',
  // Slip-level tags (2026-11). APPEND ONLY: stored attempts and cached
  // `mistake:<tag>:n` lessons name these strings, so never reorder or rename.
  // Per-tag labels, hints and home topics live in ./mistake-tags.ts.
  'misread-input-shape',
  'bounds-guard-order',
  'iteration-idiom',
  'pointer-update-order',
  'search-boundary',
  'visited-timing',
  'copy-vs-reference',
  'recursion-return',
] as const;
export type MistakeTag = (typeof MISTAKE_TAGS)[number];

// -----------------------------------------------------------------------------
// Pattern primers — durable per-pattern cheat-sheet cards
// -----------------------------------------------------------------------------
export interface Primer {
  /** The algorithmic pattern this primer covers (the topic id). */
  pattern: string;
  /** Signals/cues in a prompt that point at this pattern. */
  recognitionCues: string[];
  /** A reusable JS code skeleton for applying the pattern. */
  template: string;
  /** Common ways people get it wrong. */
  pitfalls: string[];
  /** One canonical worked example (title + the key insight). */
  example: { title: string; insight: string };
}

// -----------------------------------------------------------------------------
// Study — guided, never-ending reading feed built on the curriculum spine
// -----------------------------------------------------------------------------
/** The kinds of reading unit a track (or the personalized phase) can emit. */
export const LESSON_KINDS = [
  'concept',
  'template',
  'pitfall',
  'walkthrough',
  'variation',
  'mistake',
] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

/** One screenful of reading — the atomic unit of the Study feed. */
export interface Lesson {
  /** `${topic}:${seq}` for track lessons; `mistake:${tag}:${n}` etc. for personalized. */
  id: string;
  topic: Topic;
  kind: LessonKind;
  /** Position in the topic track; personalized lessons use seq >= 1000. */
  seq: number;
  title: string;
  /** Markdown — renders through the existing `.prose-cg` / `.prose-study` styles. */
  body: string;
  /** Optional JS snippet, rendered in its own <pre>. */
  code?: string;
  /** One sentence: the thing to remember. */
  takeaway: string;
}

/** A planned-but-not-necessarily-written lesson slot in a topic's track. */
export interface TrackOutlineItem {
  seq: number;
  kind: LessonKind;
  title: string;
  brief: string;
}

/** Where the reader currently is: topic + seq within that topic's track. */
export interface StudyPosition {
  topic: Topic;
  seq: number;
  /** Total lessons in the current topic's track (seq 0 + outline items). */
  total: number;
}

/** GET /api/study/feed and GET /api/study/jump/:topic. */
export interface StudyFeedResponse {
  /** Only ever already-cached lessons — the feed never blocks on generation. */
  lessons: Lesson[];
  position: StudyPosition;
  /** True when the next lesson is being generated right now. */
  warming: boolean;
  /** True only if nothing more can ever be served. */
  exhausted: boolean;
  /**
   * The feed in coach order, one entry per position. An entry is either a
   * served lesson (its id is in `lessons`) or a `stub`: a FIX lesson that has
   * not been written yet and is only ever written on an explicit click
   * (POST /study/lesson/:id/write). Older servers omit it; clients then fall
   * back to `lessons`.
   */
  items?: StudyFeedItem[];
}

/** Why the coach put a lesson here (see server coach.brain.ts). */
export type StudyIntent = 'fix' | 'due' | 'pre-read' | 'push' | 'ladder';

/** The problem set to practise after reading: Grind `?topic=&tag=`. */
export interface StudyPractice {
  topic: Topic;
  difficulty: Difficulty;
  tag?: string;
  reviewProblemId?: string;
}

/**
 * One coach step, as Grind sees it (server coach.brain CoachStep, flattened):
 * the lesson to read and the practice it leads into. Used for the soft
 * read-first gate before a problem and the post-submit fix offer.
 */
export interface CoachNudge {
  intent: StudyIntent;
  topic: Topic;
  tag?: string;
  /** One line, e.g. "Because you slipped on search boundaries". */
  reason: string;
  /** The lesson to read — the id POST /study/read takes. */
  lessonId: string;
  title: string;
  kind: LessonKind;
  /** False = not written yet; Learn shows it as a stub (written on click only). */
  cached: boolean;
  practice: StudyPractice;
}

/** A not-yet-written FIX lesson: rendered as a "write this lesson" card. */
export interface StudyStub {
  lessonId: string;
  topic: Topic;
  title: string;
  kind: LessonKind;
  tag?: string;
}

export interface StudyFeedItem {
  lessonId: string;
  /** One line, e.g. "Because you slipped on search boundaries". */
  reason: string;
  intent: StudyIntent;
  /** Present only for an unwritten lesson. */
  stub?: StudyStub;
  practice: StudyPractice;
}

/** POST /api/study/lesson/:id/write. */
export interface StudyWriteResponse {
  lesson: Lesson;
}

/** POST /api/study/read body. */
export interface StudyReadRequest {
  lessonId: string;
  /** Mark it as "didn't stick" so it resurfaces in the re-read phase. */
  fuzzy?: boolean;
}

/** POST /api/study/read response. */
export interface StudyReadResponse {
  ok: true;
}

/** One row of the jump-to index grid. */
export interface StudyIndexEntry {
  topic: Topic;
  total: number;
  read: number;
  /** 0..1 mastery estimate for the topic (same scale as PatternStat). */
  mastery: number;
}

/** GET /api/study/index. */
export interface StudyIndexResponse {
  topics: StudyIndexEntry[];
}

// -----------------------------------------------------------------------------
// Hints
// -----------------------------------------------------------------------------
export type HintLevel = 1 | 2 | 3;
export interface Hint {
  level: HintLevel;
  text: string;
}

// -----------------------------------------------------------------------------
// Progress / history
// -----------------------------------------------------------------------------
export interface PatternStat {
  pattern: string;
  attempted: number;
  solved: number;
  /** ISO timestamp of the most recent attempt against this pattern, or null. */
  lastSeen: string | null;
  /**
   * DISPLAY-ONLY 0..1 ordinal derived from the tier ladder, not a solve rate:
   * `(levelIndex + towardNext / TIER_REQUIREMENT) / 4`. Each completed tier is
   * a quarter of the bar, so 0.25 == the easy tier is complete. See
   * `curriculum.masteryScore`.
   */
  masteryScore: number;
}

export interface ProgressStats {
  patterns: PatternStat[];
  /** Count of review-queue items currently due (retrieval loop). */
  reviewDue: number;
}

/** A recorded attempt (as returned by /api/history). */
export interface AttemptRecord {
  id: string;
  problemId: string;
  problemTitle: string;
  pattern: string;
  difficulty: Difficulty;
  solved: boolean;
  hintsUsed: number;
  testsPassed: number;
  testsTotal: number;
  createdAt: string;
}

// -----------------------------------------------------------------------------
// Reflect — the progress dashboard (GET /api/reflect)
// -----------------------------------------------------------------------------
// One endpoint, everything precomputed server-side where the curriculum logic
// already lives. The client renders; it never re-derives mastery or unlock math.

/**
 * A topic's position in the skill tree. Ordinal, not categorical:
 * locked → available → practiced → tiered.
 *
 * `tiered` = has completed at least one difficulty tier, which is exactly the
 * condition that opens its dependents. (There is no "mastered" state: a topic
 * is never finished, it is only at some tier.)
 */
export type ReflectTreeState = 'locked' | 'available' | 'practiced' | 'tiered';

/** One node of the prerequisite DAG, with everything the tree + tooltip need. */
export interface ReflectTreeNode {
  topic: Topic;
  state: ReflectTreeState;
  /** Display-only 0..1 ordinal derived from the tier ladder (see PatternStat). */
  mastery: number;
  /** Highest tier COMPLETED (3 distinct hint-free solves at that difficulty). */
  tier: TierLevel;
  /** Short human label for `tier` — `unranked`, `easy`, … , `expert ×7`. */
  tierLabel: string;
  /** The tier being worked on now, or null once `expert` is complete. */
  nextTier: Difficulty | null;
  /** Distinct hint-free solves banked at `nextTier` (0 when it is null). */
  towardNext: number;
  /** Distinct hint-free solves that complete a tier (TIER_REQUIREMENT). */
  tierRequirement: number;
  /** Distinct hint-free solves per difficulty — the raw tier evidence. */
  cleanSolves: Record<Difficulty, number>;
  solved: number;
  attempts: number;
  /** The difficulty the adaptive scheduler currently serves for this topic. */
  difficulty: Difficulty;
  /** Spaced-repetition box, and the current clean-solve streak. */
  box: number;
  streak: number;
  lessonsRead: number;
  lessonsTotal: number;
  prereqs: Topic[];
  /** Longest path from a root topic — the tree's layer index. */
  depth: number;
}

/** The headline: the cheapest single move that opens new territory. */
export interface ReflectNextUnlock {
  /** The topic to practice. */
  topic: Topic;
  /**
   * Distinct NEW problems `topic` must be solved on — at UNLOCK_TIER, hint-free
   * — to complete that tier and open its dependents. Re-solving a problem that
   * already counted does nothing.
   */
  cleanSolvesNeeded: number;
  /** `topic`'s display score right now, 0..1. */
  currentMastery: number;
  /** Topics that stop being locked once `topic` completes the unlock tier. */
  unlocks: Topic[];
}

/** The stat-tile row above the tree. */
export interface ReflectTiles {
  /** Distinct problems solved at least once. */
  solved: number;
  /** Topics that are not locked — i.e. reachable right now. */
  topicsReached: number;
  /** Consecutive days (ending today or yesterday) with at least one attempt. */
  streak: number;
  /** Fraction of attempts made with zero hints, 0..1. */
  hintFreeRate: number;
  /**
   * Total difficulty tiers completed across every topic. Uncapped by design —
   * this is the number that keeps going up once the tree is fully open.
   */
  tiersCleared: number;
  lessonsRead: number;
  reviewDue: number;
}

/** One cell of the activity heatmap. */
export interface ReflectActivityDay {
  /** UTC calendar day, `YYYY-MM-DD`. */
  date: string;
  attempts: number;
  solved: number;
}

/** One problem's summary, for the trend charts. */
export interface ReflectTrendPoint {
  problemId: string;
  title: string;
  topic: Topic;
  /** testsPassed / testsTotal on the FIRST submit, 0..1. */
  firstSubmitRatio: number;
  /** 1-indexed submit that first passed, or null if never solved. */
  submitsToPass: number | null;
  /** Minutes from first submit to the solving submit, or null if never solved. */
  minutesToSolve: number | null;
  /** ISO timestamp of the first submit — the point's x position. */
  at: string;
}

/** One mistake-ledger row, split into recent vs earlier halves of history. */
export interface ReflectMistake {
  tag: string;
  count: number;
  /** Occurrences in the more recent half of tagged attempts. */
  recent: number;
  /** Occurrences in the earlier half. */
  earlier: number;
}

/** GET /api/reflect — the whole dashboard in one payload. */
export interface ReflectResponse {
  /** One node per topic, in curriculum order (prerequisites before dependents). */
  tree: ReflectTreeNode[];
  nextUnlock: ReflectNextUnlock | null;
  tiles: ReflectTiles;
  /** Exactly 84 days, oldest first, gaps filled with zeros. */
  activity: ReflectActivityDay[];
  /** One point per attempted problem, chronological by first submit. */
  trend: ReflectTrendPoint[];
  /** Ranked by total count, descending. */
  mistakes: ReflectMistake[];
  /**
   * The coach's next lesson to read (top plan step with a read), for the
   * "Next read" link. Absent when there is nothing to read. Free: no model call.
   */
  nextRead?: { lessonId: string; title: string; reason: string } | null;
}

// -----------------------------------------------------------------------------
// API request / response payloads
// -----------------------------------------------------------------------------
export interface GenerateProblemRequest {
  topic: Topic;
  difficulty: Difficulty;
}

export interface RunRequest {
  problemId: string;
  code: string;
}

export interface SubmitRequest {
  problemId: string;
  code: string;
  /** Optional pre-solve prediction (retrieval loop / calibration). */
  prediction?: Prediction;
}

/**
 * One line of the NDJSON stream from POST /api/submit.
 *
 * WHY THIS IS A STREAM AND NOT ONE JSON BODY. The hidden tests finish in a
 * couple of seconds; the coaching call after them is `role: 'workhorse'`,
 * `maxTokens: 8000`, `thinking: 'adaptive'`, with a budget of 180s on Anthropic
 * and 300s on a local endpoint (DEFAULT_TIMEOUT_MS). Holding the verdict — which
 * is already computed and sitting in a variable — behind a multi-minute essay is
 * the single longest unexplained wait in the app.
 *
 * The shape is copied deliberately from POST /api/setup/seed, for the same
 * reason it was chosen there: a POST that spends money cannot use EventSource,
 * and NDJSON needs no reconnection semantics — when the socket dies the run is
 * over, which is exactly true.
 *
 * ORDER IS GUARANTEED: `result` is always written first and always exactly once;
 * `coaching` follows it and also exactly once (a coaching failure degrades to a
 * stub brief rather than being omitted, so the client never waits forever).
 */
export type SubmitEvent =
  | {
      type: 'result';
      result: SubmitResult;
      /**
       * The reference solution, returned ONLY once the submission was accepted —
       * you earned it by solving it. Absent on every unsolved submit, which is
       * what keeps `toPlayerProblem` stripping it meaningful.
       */
      referenceSolution?: string;
    }
  | {
      type: 'coaching';
      coaching: CoachingBrief;
      /**
       * The coach's "3-min fix" offer: this submit was the FIX_OFFER_SLIPS-th
       * slip of the same tag in the window and its fix lesson is unread since.
       * Deterministic, no model call.
       */
      fixOffer?: CoachNudge;
    };

/** POST /api/reveal — "show me the answer", at the cost of the clean-solve credit. */
export interface RevealRequest {
  problemId: string;
}

export interface RevealResponse {
  referenceSolution: string;
  /**
   * Always true: a reveal is recorded server-side and forces the attempt to be
   * counted as assisted, exactly like a hint. It can never earn tier credit.
   */
  assisted: true;
}

/**
 * POST /api/coaching/fix — "show me what that line should have been".
 *
 * A sibling of /api/reveal rather than a variant of it: /api/reveal takes a
 * `problemId` and hands back the whole reference solution, this takes an opaque
 * `fixId` and hands back a few lines. Different payload, different price to the
 * reader, same ledger (see RevealResponse.assisted).
 */
export interface CoachFixRequest {
  fixId: string;
}

export interface CoachFixResponse {
  /** The candidate's own lines, as submitted — the "before" half of the diff. */
  before: string;
  /** The coach's corrected version of those lines. Unverified model output:
   * read-only, never spliced into the editor. */
  after: string;
  /**
   * Always true, and true for the same reason it is on RevealResponse: this is
   * corrected code, so it is a reveal. The row is written before the body is
   * returned, so nothing the client does afterwards can un-charge it.
   */
  assisted: true;
}

export interface HintRequest {
  problemId: string;
  code: string;
  level: HintLevel;
}

export interface HistoryResponse {
  attempts: AttemptRecord[];
}

// -----------------------------------------------------------------------------
// Adaptive Grind Mode — scheduler, sessions, coach planning
// -----------------------------------------------------------------------------
/** The kind of intent the deterministic scheduler picks for the next problem. */
export type SchedulerIntentKind =
  | 'warm-up'
  | 'reinforce'
  | 'variation'
  | 'level-up'
  | 'new-pattern'
  | 'review'
  | 'sprinkle';

/** The player-facing "why this problem" note attached to each served problem. */
export interface SchedulerWhy {
  kind: SchedulerIntentKind;
  text: string;
  topic: Topic;
  difficulty: Difficulty;
}

/** Claude's once-per-session plan (theme + coach intro + biased focus topics). */
export interface SessionPlan {
  theme: string;
  coachIntro: string;
  focus: Topic[];
  /** "Just grind" only: the fixed steps of the guided session, in order. */
  just?: JustGrindStep[];
}

/** One step of a "Just grind" session (server/services/just-grind.compute.ts). */
export interface JustGrindStep {
  /** grind = a fresh Grinding medium; learn = a Learning pattern's easy; review = a due review. */
  kind: 'grind' | 'learn' | 'review';
  /** The pattern (null for review: the queue decides). */
  topic: Topic | null;
}

/** Where a served problem sits in a "Just grind" session ("2/4"). */
export interface JustGrindProgress {
  step: number;
  total: number;
  kind: JustGrindStep['kind'];
  /** No hints, predict first: true for every Just-grind problem. */
  strict: true;
}

/** The "done for today" card that ends a Just-grind session. */
export interface JustGrindSummary {
  items: Array<{
    problemId: string;
    title: string;
    topic: Topic;
    kind: JustGrindStep['kind'];
    /** Passed on the first submit with no hints. */
    firstTry: boolean;
    solved: boolean;
    attempted: boolean;
  }>;
  /** The mock furthest behind, when a mock is the biggest readiness gap (skippable). */
  mock: { kind: string; label: string; evidence: string; href: string } | null;
  /** Learning patterns that have earned "Ready to grind this one?". */
  graduate: Topic[];
}

/** POST /api/session/:id/next once a Just-grind session has served every step. */
export interface JustGrindDone {
  sessionId: string;
  done: JustGrindSummary;
}

/** A problem served inside a grind session (POST /api/session/:id/next). */
export interface GrindProblem {
  sessionId: string;
  problem: Problem;
  why: SchedulerWhy;
  /** Best-effort short label for the likely next problem (UI peek). */
  upNext?: string;
  /**
   * Soft gate: read this before the problem (a topic never attempted whose
   * skeleton lesson is unread). Purely additive — never changes the pick.
   */
  readFirst?: CoachNudge;
  /** Set on "Just grind" sessions: progress through the fixed steps. */
  just?: JustGrindProgress;
}

/** Response for POST /api/session/start. */
export interface SessionStartResponse {
  sessionId: string;
  plan: SessionPlan;
  problem: Problem;
  why: SchedulerWhy;
  upNext?: string;
  /**
   * Soft gate: read this before the problem (a topic never attempted whose
   * skeleton lesson is unread). Purely additive — never changes the pick.
   */
  readFirst?: CoachNudge;
  /** Set on "Just grind" sessions: progress through the fixed steps. */
  just?: JustGrindProgress;
}

// -----------------------------------------------------------------------------
// Ask the coach — conversational follow-up Q&A
// -----------------------------------------------------------------------------
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AskRequest {
  problemId: string;
  code: string;
  question: string;
  history?: ChatTurn[];
  /**
   * Per-test outcomes of the most recent submission, when the client has them.
   * Without these the tutor cannot see WHICH test failed or why, so "why did
   * mine fail?" is answered by guessing from the code alone.
   */
  results?: TestResult[];
}

export interface AskResponse {
  answer: string;
}

// -----------------------------------------------------------------------------
// Settings — the server-side, single-user preference store
// -----------------------------------------------------------------------------
// One shape for GET and PUT, both partial-friendly on the wire. Every future
// setting (provider, model, apiKeyRef) is another optional field here backed by
// another ROW — never another table and never a migration.

/**
 * Everything the client is allowed to know about the configured API key.
 *
 * There is deliberately no field here that could carry the key itself. `suffix`
 * is the last four characters — enough to recognise which key is installed,
 * useless to anyone who intercepts it. See src/server/services/apikey.service.ts.
 */
export interface ApiKeyStatus {
  configured: boolean;
  /**
   * Where the live key comes from. `env` means the deploy supplies it
   * (ANTHROPIC_API_KEY) and the environment ALWAYS wins — a key stored through
   * the wizard is kept as a fallback but is not what the SDK is using, and the
   * setup screen says so rather than pretending the paste took effect.
   */
  source: 'env' | 'settings' | null;
  suffix: string | null;
}

/** Response for GET /api/settings and PUT /api/settings (the full live state). */
export interface SettingsResponse {
  /** The language the app generates and serves problems in right now. */
  language: Language;
  /** Status only — never the key. */
  apiKey: ApiKeyStatus;
  /**
   * "AI reviews" (default on): the automatic small calls — warm-up card
   * grading, the Recognize check on reveal, step reviews, the auto debrief.
   */
  aiReviews: boolean;
  /** Envelope Guided: fade a step type after 3 right in a row (default off). */
  envelopeFadeSteps: boolean;
  /** Provide a MinHeap global in JavaScript submissions (default off). */
  jsMinHeap: boolean;
  /** What problems the grind may hand out: difficulties, pattern states, reviews. */
  pickPrefs: PickPrefs;
  /** Read-only context for the pattern screen. */
  pickInfo: PickPrefsInfo;
}

export interface PickPrefsInfo {
  /** False = still the defaults (the player has not saved their own). */
  saved: boolean;
  /** Learning patterns that have earned "Ready to grind this one?". */
  ready: Topic[];
  /** The next pattern to learn, by interview frequency (null = nothing left). */
  suggestNext: Topic | null;
  /** First-try history per pattern (different problems tried / passed first submit). */
  history: Partial<Record<Topic, { tried: number; firstTryPassed: number }>>;
  /** One line summary, e.g. "Mediums only · grinding 10 · fresh only". */
  summary: string;
}

/** Body for PUT /api/settings. Every field optional — omitted means unchanged. */
export interface SettingsUpdateRequest {
  language?: Language;
  /**
   * A new Anthropic key. Validated against the provider before it is stored, so
   * a 400 from this endpoint means "that key does not work", not "malformed".
   * Write-only: it is never echoed back.
   */
  apiKey?: string;
  aiReviews?: boolean;
  envelopeFadeSteps?: boolean;
  jsMinHeap?: boolean;
  /** Partial: only the given fields (and only the given patterns) change. */
  pickPrefs?: Partial<PickPrefs>;
}

// -----------------------------------------------------------------------------
// Which model answers — the provider configuration, over HTTP
// -----------------------------------------------------------------------------
// Two rows in `settings` (`llm.workhorse`, `llm.tutor`), one screen in the
// wizard, and one rule that governs every shape below: A CREDENTIAL NEVER COMES
// BACK OUT. The endpoint's bearer token — for the minority of endpoints that
// need one — is described exactly the way the Anthropic key is, as
// {configured, source, suffix}, and by nothing else.

/** Which implementation answers. Mirrors llm.types.ProviderId. */
export type LlmProviderId = 'anthropic' | 'openai-compatible';

/**
 * Where a resolved field came from.
 *
 * `env` is the one the wizard has to render specially: the deploy set it, the
 * environment always wins, and offering to change it would write a row that is
 * then never used.
 */
export type LlmFieldSource = 'env' | 'settings' | 'default';

/** A credential's status. Never the credential. Same shape as ApiKeyStatus. */
export interface CredentialStatus {
  configured: boolean;
  source: 'env' | 'settings' | null;
  suffix: string | null;
}

/** How one role (workhorse or tutor) is routed right now. */
export interface LlmRoleStatus {
  provider: LlmProviderId;
  model: string;
  /**
   * What this role would use with nothing stored and nothing pinned.
   *
   * Reported rather than assumed by the client, because the two Anthropic roles
   * do NOT share a default — the workhorse is `claude-sonnet-5` and the tutor is
   * `claude-opus-5` — and a UI that offered to "restore the default" would
   * otherwise have to keep its own copy of those ids. Empty string on the local
   * path, where there deliberately is no default model.
   */
  defaultModel: string;
  /** Only meaningful for `openai-compatible`. Userinfo is stripped before storing. */
  endpoint: string | null;
  source: {
    provider: LlmFieldSource;
    model: LlmFieldSource;
    endpoint: LlmFieldSource;
    endpointKey: LlmFieldSource;
  };
  /** The endpoint's bearer token, described. Never the token. */
  credential: CredentialStatus;
}

/** Response for GET /api/providers, and the `llm` block of GET /api/setup/state. */
export interface LlmStatus {
  workhorse: LlmRoleStatus;
  tutor: LlmRoleStatus;
  /**
   * True when the deploy pins the provider, model or endpoint through the
   * environment. The wizard renders the whole step read-only when it is: a row
   * written under an env-pinned field is a row that never takes effect.
   */
  envLocked: boolean;
  /**
   * Model ids this deploy refuses to send work to (CODEGRIND_MODEL_DENY). They
   * are filtered out of the picker rather than rejected after the fact — see
   * the Plex-starvation incident behind the deny list.
   */
  deny: string[];
  /** True when some call still routes to Anthropic, i.e. a key is required. */
  needsAnthropicKey: boolean;
}

/** Body for POST /api/providers/models — ask an endpoint what it serves. */
export interface LlmModelsRequest {
  endpoint: string;
  /** Optional bearer token, for the vLLM-behind-auth case. Never echoed back. */
  endpointKey?: string;
}

/** Response for POST /api/providers/models. */
export interface LlmModelsResponse {
  /** What the endpoint advertises, with any denied id removed. */
  models: string[];
  /** How many ids the deny list removed. Shown so the absence is not a mystery. */
  denied: number;
}

/**
 * What the validation call measured. Only ever returned on success — a failure
 * is a 400 with a message, because a configuration that fails this is not stored.
 */
export interface LlmProviderCheck {
  /** What the endpoint said it actually served. A router may substitute. */
  servedModel: string;
  latencyMs: number;
  /**
   * How long a real problem is expected to take to write, derived from the
   * measured token rate rather than guessed. Drives the seed step's copy.
   */
  estimatedProblemSeconds: number;
  /** Plain-language consequence of a slow endpoint. Not a gate. */
  warning: string | null;
}

/** Body for PUT /api/providers. */
export interface LlmConfigRequest {
  provider: LlmProviderId;
  /** Required for `openai-compatible`; ignored for `anthropic`. */
  endpoint?: string;
  model?: string;
  /** Write-only. Omit for the usual keyless LAN endpoint. */
  endpointKey?: string;
  /**
   * The **tutor's** model, when it should not be the role's own default.
   *
   * Anthropic only, and it exists because the two roles have never matched
   * there: `llm.client` defaults the workhorse to `claude-sonnet-5` and the
   * tutor to `claude-opus-5`, so every coach follow-up ran on the pricier model
   * with nothing on screen saying so. Send the workhorse's model id to pin them
   * together, `null` to go back to the default, and omit it to leave whatever is
   * stored alone. Ignored on the local path, where both roles are the same model
   * and there is no bill either way.
   */
  chatModel?: string | null;
}

/** Response for PUT /api/providers. */
export interface LlmConfigResponse {
  llm: LlmStatus;
  /** Absent on the Anthropic path, which has its own key check. */
  check: LlmProviderCheck | null;
}

// -----------------------------------------------------------------------------
// First run — what the setup screen needs to know, and what seeding reports
// -----------------------------------------------------------------------------

/** One language's readiness, for the setup screen's picker. */
export interface SetupLanguageState {
  language: Language;
  displayName: string;
  /** Rows in the bank for this language, including used and unverified ones. */
  banked: number;
  /** Problems this language could hand out right now — the number that matters. */
  servable: number;
  /**
   * Whether a sandbox harness for this language exists in this build.
   *
   * `LANGUAGES` lists Java, and Java's runner has not been written — offering
   * it in the setup picker would sell somebody a language whose every problem
   * fails to canonicalize. The server answers this by looking for
   * `test-harness/<language>/Dockerfile`, which is the same fact
   * `cg_buildable_languages` in bin/lib/languages.sh reports, read from the
   * same directory rather than from a second hand-maintained list.
   */
  supported: boolean;
}

/** Response for GET /api/setup/state. */
export interface SetupState {
  /**
   * Whether the setup screen should take over the app.
   *
   * DERIVED, never a stored "have I onboarded" flag: it is true when there is
   * no usable API key, or when the active language has nothing it can serve.
   * A flag would be trippable by a returning user (a cleared browser profile, a
   * restored database) and would be wrong in both directions.
   */
  needed: boolean;
  reason: 'no-api-key' | 'empty-bank' | null;
  /**
   * Whether "skip for now" is offered. Never when the key is missing — there is
   * nothing to skip TO, since every interesting path needs the provider.
   */
  dismissible: boolean;
  apiKey: ApiKeyStatus;
  /**
   * Which model answers, and whether the deploy pinned it.
   *
   * The wizard's first step is a PROVIDER step, not a key step: an install
   * pointed at a local endpoint needs no key and must not be asked for one.
   */
  llm: LlmStatus;
  language: Language;
  languages: SetupLanguageState[];
  /**
   * Optional integrations this install has configured. The client hides every
   * entry point of one that is off. `storyBank`: CODEGRIND_STORY_BANK_URL is set
   * (the story forge, the mock's story bank, job-posting links).
   */
  integrations: { storyBank: boolean };
}

/** One topic+difficulty slot in a seeding plan. */
export interface SeedSlot {
  topic: Topic;
  difficulty: Difficulty;
  /** Already servable in this slot. */
  have: number;
  /** Still to generate. */
  need: number;
}

/**
 * A line of the NDJSON stream from POST /api/setup/seed.
 *
 * Every number in these is real: `total` is counted from the database before
 * any generating starts, and `done` advances only when a generation call has
 * returned. Nothing here is on a timer — a bar built from these events stalls
 * when the work stalls, which is the honest thing to show for 15-30 second
 * steps.
 */
export type SeedEvent =
  | {
      type: 'plan';
      language: Language;
      slots: SeedSlot[];
      total: number;
      alreadyStocked: number;
      bankSize: number;
      dryRun: boolean;
    }
  | { type: 'generating'; done: number; total: number; topic: Topic; difficulty: Difficulty }
  | {
      type: 'generated';
      done: number;
      total: number;
      topic: Topic;
      difficulty: Difficulty;
      title: string;
      sampleTests: number;
      hiddenTests: number;
    }
  | {
      type: 'failed';
      done: number;
      total: number;
      topic: Topic;
      difficulty: Difficulty;
      message: string;
    }
  | {
      type: 'done';
      language: Language;
      generated: number;
      skipped: number;
      attempts: number;
      failures: string[];
      bankSize: number;
      dryRun: boolean;
    };

// -----------------------------------------------------------------------------
// Bank status — what can be served right now, and what a miss will cost
// -----------------------------------------------------------------------------
/** One topic+difficulty slot and how many problems it can hand out this second. */
export interface BankSlot {
  topic: Topic;
  difficulty: Difficulty;
  /** Unused AND canonicalized — the same predicate `findUnusedProblem` uses. */
  servable: number;
}

/**
 * GET /api/bank — "what would happen if I asked for a problem right now?"
 *
 * Two questions, one round trip, because both callers ask them together:
 *
 *   1. WHICH SLOT IS STOCKED. Seeding fills `easy` × the four ROOT_TOPICS and
 *      nothing else, while /manual used to default to `two-pointer`/`easy` — a
 *      slot that is empty by construction on every fresh install. So a brand-new
 *      user's very first click on Manual paid a full cold generation under the
 *      words "Loading problem…". `suggested` is the fix, and it is a QUERY rather
 *      than a second hardcoded topic so it stays right as the bank changes.
 *   2. HOW LONG A MISS TAKES. `generationSeconds` is measured, never guessed —
 *      see pace.service.ts.
 */
export interface BankStatus {
  language: Language;
  /** Across every slot. 0 means every request is a cold generation. */
  servableTotal: number;
  /** Only the slots that can serve something; an empty bank sends `[]`. */
  slots: BankSlot[];
  /** The best slot to open on, or null when nothing is banked at all. */
  suggested: { topic: Topic; difficulty: Difficulty } | null;
  /** Seconds one generation takes on this install, or null if never measured. */
  generationSeconds: number | null;
  /**
   * Where that number came from. `measured` is this install's own generations,
   * `probe` is the provider check the setup wizard already ran, and `null` means
   * there is no measurement and the UI must not pretend otherwise.
   */
  generationSource: 'measured' | 'probe' | null;
}
