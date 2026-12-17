import Database from 'better-sqlite3';
import { migrate } from './db.migrate.js';
import type { LessonMeta } from './study.order.js';
import {
  FOUNDATIONAL_START,
  countCleanSolves,
  emptyCleanSolves,
  masteryScore,
  tierLevel,
  workingDifficulty,
  type AttemptCredit,
} from './curriculum.js';
import fs from 'node:fs';
import path from 'node:path';
import { TOPICS } from '../../shared/types.js';
import { isNearMiss, type ClosenessAttempt } from '../../shared/closeness.js';
import { DEFAULT_LANGUAGE, isLanguage, type Language } from '../../shared/languages.js';
import {
  DEFAULT_PICK_PREFS,
  PICK_PREFS_KEY,
  difficultyAllowed,
  normalizePickPrefs,
  topicAllowed,
  type PickPrefs,
  type TopicHistory,
} from '../../shared/pick-prefs.js';
// The language the SHARED study corpus is authored in. Imported rather than
// re-declared so there is exactly one answer to "which stored snippet is the
// original"; llm.language.ts is a leaf of pure constants, so this pulls in no
// SDK and no API key.
import { CORPUS_LANGUAGE } from './llm.language.js';
import { ladderOnCleanSolve, ladderOnMiss, ladderSnoozeDue, type LadderRow } from './review-ladder.js';
import { dayStartMs, localDay, todayTz } from './today.compute.js';
import { finalReviewDay, isRoundType, nearestLoop, type InterviewLoop, type RoundType } from '../../shared/loops.js';
import type {
  ProblemRecord,
  Problem,
  Difficulty,
  Topic,
  AttemptRecord,
  PatternStat,
  SessionPlan,
  Prediction,
  Primer,
  Lesson,
  LessonKind,
  TrackOutlineItem,
} from '../../shared/types.js';

// -----------------------------------------------------------------------------
// Connection — SQLite on NVMe (DATA_DIR, gitignored). WAL for concurrency.
// -----------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || './data';
fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, 'codegrind.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// -----------------------------------------------------------------------------
// Schema (idempotent, created on startup)
// -----------------------------------------------------------------------------
db.exec(`
  CREATE TABLE IF NOT EXISTS problems (
    id                TEXT PRIMARY KEY,
    title             TEXT NOT NULL,
    prompt            TEXT NOT NULL,
    examples          TEXT NOT NULL,   -- JSON Example[]
    constraints       TEXT NOT NULL,   -- JSON string[]
    difficulty        TEXT NOT NULL,
    topic             TEXT NOT NULL,
    pattern           TEXT NOT NULL,
    starterCode       TEXT NOT NULL,
    functionName      TEXT NOT NULL,
    sampleTests       TEXT NOT NULL,   -- JSON TestCase[]
    hiddenTests       TEXT NOT NULL,   -- JSON TestCase[] (server-only)
    referenceSolution TEXT NOT NULL,   -- server-only
    used              INTEGER NOT NULL DEFAULT 0,
    createdAt         TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS attempts (
    id           TEXT PRIMARY KEY,
    problemId    TEXT NOT NULL,
    pattern      TEXT NOT NULL,
    difficulty   TEXT NOT NULL,
    solved       INTEGER NOT NULL,
    hintsUsed    INTEGER NOT NULL DEFAULT 0,
    testsPassed  INTEGER NOT NULL,
    testsTotal   INTEGER NOT NULL,
    code         TEXT NOT NULL,
    createdAt    TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_attempts_pattern ON attempts(pattern);
  CREATE INDEX IF NOT EXISTS idx_attempts_problem ON attempts(problemId);
  CREATE INDEX IF NOT EXISTS idx_problems_slot ON problems(topic, difficulty, used);

  -- Adaptive Grind Mode: per-topic spaced-repetition / progression state.
  CREATE TABLE IF NOT EXISTS skill_state (
    topic             TEXT PRIMARY KEY,
    currentDifficulty TEXT NOT NULL DEFAULT 'easy',
    box               INTEGER NOT NULL DEFAULT 0,
    ease              REAL NOT NULL DEFAULT 2.5,
    streak            INTEGER NOT NULL DEFAULT 0,
    attempts          INTEGER NOT NULL DEFAULT 0,
    solved            INTEGER NOT NULL DEFAULT 0,
    hintsSum          INTEGER NOT NULL DEFAULT 0,
    lastResult        TEXT,
    lastSeenAt        TEXT,
    dueAt             TEXT
  );

  -- Adaptive Grind Mode: one row per grind sitting.
  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    createdAt  TEXT NOT NULL,
    plan       TEXT NOT NULL,   -- JSON SessionPlan
    served     INTEGER NOT NULL DEFAULT 0,
    lastTopic  TEXT
  );

  -- Retrieval loop: spaced re-solve queue of failed / hint-assisted problems.
  CREATE TABLE IF NOT EXISTS review_queue (
    problemId  TEXT PRIMARY KEY,
    reason     TEXT NOT NULL,          -- 'failed' | 'hinted'
    dueAt      TEXT NOT NULL,          -- ISO; earliest due<=now, cleared IS NULL = serve
    attempts   INTEGER NOT NULL DEFAULT 0,
    clearedAt  TEXT,                   -- set by a clean solve at the top rung
    createdAt  TEXT NOT NULL,
    rung       INTEGER NOT NULL DEFAULT 0, -- review-ladder.ts RUNG_DAYS index
    lastMissAt TEXT,                   -- the last miss; a same-day solve does not clear
    lastCreditAt TEXT                  -- the last same-day partial-credit climb (one per day)
  );

  CREATE INDEX IF NOT EXISTS idx_review_due ON review_queue(clearedAt, dueAt);

  -- Pattern primers: durable per-pattern cheat-sheet cards (generated + cached).
  CREATE TABLE IF NOT EXISTS pattern_primers (
    pattern    TEXT PRIMARY KEY,       -- the topic id
    data       TEXT NOT NULL,          -- JSON Primer
    createdAt  TEXT NOT NULL
  );

  -- Study: per-topic reading track (cheap outline call, cached forever).
  CREATE TABLE IF NOT EXISTS lesson_tracks (
    topic     TEXT PRIMARY KEY,
    outline   TEXT NOT NULL,          -- JSON TrackOutlineItem[]
    createdAt TEXT NOT NULL
  );

  -- Study: one written lesson (markdown body), cached forever, never invalidated.
  CREATE TABLE IF NOT EXISTS lessons (
    id        TEXT PRIMARY KEY,
    topic     TEXT NOT NULL,
    kind      TEXT NOT NULL,
    seq       INTEGER NOT NULL,
    title     TEXT NOT NULL,
    data      TEXT NOT NULL,          -- JSON Lesson
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_lessons_topic_seq ON lessons(topic, seq);

  -- Answer reveals: one row the moment the reference solution is shown for a
  -- problem. Read back at submit time to force the attempt to count as
  -- assisted, so revealing can never bank a clean tier solve. Server-side on
  -- purpose — the honesty property must not depend on the client reporting it.
  CREATE TABLE IF NOT EXISTS revealed_solutions (
    problemId  TEXT PRIMARY KEY,
    revealedAt TEXT NOT NULL
  );

  -- Study: read receipts. No position table — resume is the first unread lesson.
  CREATE TABLE IF NOT EXISTS lesson_reads (
    lessonId TEXT PRIMARY KEY,
    readAt   TEXT NOT NULL,
    fuzzy    INTEGER NOT NULL DEFAULT 0
  );
`);

// -----------------------------------------------------------------------------
// Migrations — everything the CREATE TABLE IF NOT EXISTS block above cannot say.
// Idempotent, transactional, re-run on every startup. Lives in its own module
// (which takes the connection as an argument) so it is testable against an
// in-memory database without importing this file. See db.migrate.ts.
// -----------------------------------------------------------------------------
migrate(db);

// -----------------------------------------------------------------------------
// THE REQUIRED-PARAMETER RULE
// -----------------------------------------------------------------------------
// Every accessor below that reads or writes language-partitioned data takes
// `language` as a REQUIRED, LEADING, NON-DEFAULTED parameter.
//
// Not `language?: Language = 'javascript'`. An optional parameter turns every
// call site somebody forgets into a silent cross-language read that looks
// perfectly correct on a machine that only has JavaScript data — the bug would
// surface as "why is my Python ladder already at medium?" months later, on
// someone else's install. Required means a missed site is a COMPILE ERROR, and
// that is the entire point of the parameter.
//
// The exceptions, and why they are exceptions:
//   getProblem(id) / markProblemUsed(id) — the id carries its own language.
//   getSession(id) / bumpSession(id, …)  — likewise; the row reports its language.
//   review_queue / revealed_solutions writes — keyed on problemId, which is
//     already language-bound. Only the two READS that pick what to serve
//     (getDueReview, getReviewDueCount) take a language, because they select
//     ACROSS problems and a Python sitting must never be handed a JS review.
//   lessons / primers / tracks / reads — the study corpus is deliberately
//     SHARED across languages (prose is language-free; only the snippet forks,
//     via code_translations in Phase 4).
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Row <-> record mapping
// -----------------------------------------------------------------------------
interface ProblemRow {
  id: string;
  title: string;
  prompt: string;
  examples: string;
  constraints: string;
  difficulty: string;
  topic: string;
  pattern: string;
  starterCode: string;
  functionName: string;
  sampleTests: string;
  hiddenTests: string;
  referenceSolution: string;
  used: number;
  createdAt: string;
  language: string;
  canonicalized: number;
}

/**
 * Narrow a stored language cell. Every value in this column was written by code
 * in this repo, so an unknown string is a bug — but a bug that must not take the
 * whole bank down, so it degrades to the default rather than throwing on read.
 */
function toLanguage(value: string): Language {
  if (isLanguage(value)) return value;
  console.warn(`[db] unknown language "${value}" in a stored row — reading it as ${DEFAULT_LANGUAGE}`);
  return DEFAULT_LANGUAGE;
}

function rowToProblem(row: ProblemRow): ProblemRecord {
  return {
    id: row.id,
    language: toLanguage(row.language),
    title: row.title,
    prompt: row.prompt,
    examples: JSON.parse(row.examples),
    constraints: JSON.parse(row.constraints),
    difficulty: row.difficulty as Difficulty,
    topic: row.topic as Topic,
    pattern: row.pattern,
    starterCode: row.starterCode,
    functionName: row.functionName,
    sampleTests: JSON.parse(row.sampleTests),
    hiddenTests: JSON.parse(row.hiddenTests),
    referenceSolution: row.referenceSolution,
    canonicalized: row.canonicalized === 1,
    used: row.used === 1,
    createdAt: row.createdAt,
  };
}

// -----------------------------------------------------------------------------
// Problem bank
// -----------------------------------------------------------------------------
const insertProblemStmt = db.prepare(`
  INSERT INTO problems (
    id, language, title, prompt, examples, constraints, difficulty, topic, pattern,
    starterCode, functionName, sampleTests, hiddenTests, referenceSolution,
    canonicalized, used, createdAt
  ) VALUES (
    @id, @language, @title, @prompt, @examples, @constraints, @difficulty, @topic, @pattern,
    @starterCode, @functionName, @sampleTests, @hiddenTests, @referenceSolution,
    @canonicalized, @used, @createdAt
  )
`);

/**
 * Store a generated problem. No separate `language` argument: the language is a
 * property of the record (it produced that record's `expected` values), so it
 * travels with it and cannot be paired with the wrong bytes.
 */
export function insertProblem(p: ProblemRecord): void {
  insertProblemStmt.run({
    id: p.id,
    language: p.language,
    title: p.title,
    prompt: p.prompt,
    examples: JSON.stringify(p.examples),
    constraints: JSON.stringify(p.constraints),
    difficulty: p.difficulty,
    topic: p.topic,
    pattern: p.pattern,
    starterCode: p.starterCode,
    functionName: p.functionName,
    sampleTests: JSON.stringify(p.sampleTests),
    hiddenTests: JSON.stringify(p.hiddenTests),
    referenceSolution: p.referenceSolution,
    // Written explicitly on every insert. The column's SQL default is 0, so a
    // caller that forgot would store an unverified problem rather than silently
    // vouching for one — but no caller forgets, because ProblemRecord requires it.
    canonicalized: p.canonicalized ? 1 : 0,
    used: p.used ? 1 : 0,
    createdAt: p.createdAt,
  });
}

const getProblemStmt = db.prepare(`SELECT * FROM problems WHERE id = ?`);

/**
 * THE deliberate exception to the required-parameter rule: a problem id already
 * identifies exactly one problem in exactly one language, and the caller reads
 * the language back off the record. `/api/run` and `/api/submit` rely on this —
 * they carry no language at all, which is what makes running Python source
 * against the JavaScript harness structurally impossible.
 */
export function getProblem(id: string): ProblemRecord | null {
  const row = getProblemStmt.get(id) as ProblemRow | undefined;
  return row ? rowToProblem(row) : null;
}

const findUnusedStmt = db.prepare(`
  SELECT * FROM problems
  WHERE language = ? AND topic = ? AND difficulty = ? AND used = 0 AND canonicalized = 1
    AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = problems.id)
  ORDER BY createdAt ASC
  LIMIT 1
`);

/**
 * Pick an unused problem for a language+topic+difficulty slot, or null if that
 * slot of the bank is empty. The language filter is HARD on purpose: a Python
 * bank starts empty and every problem is a cold generate until it fills, which
 * is the honest cost of never serving the wrong language's test data.
 *
 * `canonicalized = 1` is the second hard filter, and it is what "refuse to serve
 * an un-canonicalized problem" actually means. A problem whose `expected` values
 * were never produced by running its own reference is not merely lower quality —
 * it may be unsolvable, and it fails in the one way the player cannot diagnose,
 * by looking exactly like their own mistake. It stays in the table (it is
 * evidence, and it may still be attached to a live attempt) but it is never
 * handed out again. Every pre-migration row was backfilled to 1, so nothing that
 * was servable yesterday stops being servable today.
 */
export function findUnusedProblem(
  language: Language,
  topic: Topic,
  difficulty: Difficulty
): ProblemRecord | null {
  const row = findUnusedStmt.get(language, topic, difficulty) as ProblemRow | undefined;
  return row ? rowToProblem(row) : null;
}

const easyExposureStmt = db.prepare(`
  SELECT topic,
         SUM(CASE WHEN used = 0 AND canonicalized = 1
                   AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = problems.id)
                  THEN 1 ELSE 0 END) AS unused,
         SUM(CASE WHEN used = 1 THEN 1 ELSE 0 END) AS served
  FROM problems
  WHERE language = ? AND difficulty = 'easy'
  GROUP BY topic
`);

/**
 * Per topic, for one language's EASY slot: how many problems are ready to
 * serve (the same predicate as findUnusedStmt) and how many have already been
 * served. The grind sprinkle (scheduler.sprinkleIntent) picks from this.
 */
export function getEasyExposure(language: Language): Map<Topic, { unused: number; served: number }> {
  const rows = easyExposureStmt.all(language) as Array<{ topic: string; unused: number | null; served: number | null }>;
  return new Map(rows.map((r) => [r.topic as Topic, { unused: r.unused ?? 0, served: r.served ?? 0 }]));
}

const countServableStmt = db.prepare(`
  SELECT COUNT(*) AS n FROM problems
  WHERE language = ? AND topic = ? AND difficulty = ? AND used = 0 AND canonicalized = 1
    AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = problems.id)
`);

/**
 * How many problems are sitting ready to be served for one slot.
 *
 * The WHERE clause is deliberately identical to `findUnusedStmt` above — this
 * counts exactly the rows that one would hand out, so "0" here and "null" there
 * can never disagree. bin/seed-bank uses it as its skip-if-exists guard, which
 * is the whole reason seeding is now idempotent: a re-run that finds the slot
 * already stocked spends nothing rather than generating a duplicate at full LLM
 * cost. If this and findUnusedStmt ever drift, seeding starts topping up slots
 * that are already full, or refuses to fill ones that are empty.
 */
export function servableBankSize(
  language: Language,
  topic: Topic,
  difficulty: Difficulty
): number {
  return (countServableStmt.get(language, topic, difficulty) as { n: number }).n;
}

const markUsedStmt = db.prepare(`UPDATE problems SET used = 1 WHERE id = ?`);
export function markProblemUsed(id: string): void {
  markUsedStmt.run(id);
}

const countBankStmt = db.prepare(`SELECT COUNT(*) AS n FROM problems WHERE language = ?`);

/** How many problems the bank holds for one language. */
export function bankSize(language: Language): number {
  return (countBankStmt.get(language) as { n: number }).n;
}

const countServableTotalStmt = db.prepare(`
  SELECT COUNT(*) AS n FROM problems
  WHERE language = ? AND used = 0 AND canonicalized = 1
    AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = problems.id)
`);

/**
 * How many problems this language could serve RIGHT NOW, across every slot.
 *
 * The same predicate as `servableBankSize` with the slot dropped, and the
 * distinction matters for exactly one caller: first-run detection. `bankSize`
 * counts rows, including ones already solved and ones that were stored before
 * a sandbox could verify them — so a brand-new install that generated one
 * problem and burned it has a non-zero bank and nothing to hand out. "Can this
 * install give me a problem without a cold 30-second generate" is what the
 * setup screen is really asking, and this is that question.
 */
export function servableBankTotal(language: Language): number {
  return (countServableTotalStmt.get(language) as { n: number }).n;
}

const servableSlotsStmt = db.prepare(`
  SELECT topic, difficulty, COUNT(*) AS n FROM problems
  WHERE language = ? AND used = 0 AND canonicalized = 1
    AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.problemId = problems.id)
  GROUP BY topic, difficulty
`);

/**
 * Every slot this language can serve from right now, with its count.
 *
 * The same predicate as `servableBankSize` again, grouped instead of filtered —
 * one query rather than the 72 (18 topics x 4 difficulties) a caller would
 * otherwise issue to ask "which slot is stocked?". The answer drives /manual's
 * opening topic: seeding only fills `easy` x the four ROOT_TOPICS, so a page
 * that opens on any other slot pays a cold generation on a brand-new install.
 */
export function servableSlots(
  language: Language
): Array<{ topic: Topic; difficulty: Difficulty; servable: number }> {
  const rows = servableSlotsStmt.all(language) as Array<{
    topic: string;
    difficulty: string;
    n: number;
  }>;
  return rows.map((r) => ({
    topic: r.topic as Topic,
    difficulty: r.difficulty as Difficulty,
    servable: r.n,
  }));
}

// -----------------------------------------------------------------------------
// Attempts
// -----------------------------------------------------------------------------
const insertAttemptStmt = db.prepare(`
  INSERT INTO attempts (
    id, problemId, language, pattern, difficulty, solved, hintsUsed,
    testsPassed, testsTotal, code, createdAt, prediction, mistakeTags
  ) VALUES (
    @id, @problemId, @language, @pattern, @difficulty, @solved, @hintsUsed,
    @testsPassed, @testsTotal, @code, @createdAt, @prediction, @mistakeTags
  )
`);

export interface AttemptInput {
  id: string;
  problemId: string;
  /**
   * REQUIRED, and denormalised against `problems.language` on purpose: six
   * accessors read `attempts` with no join at all, and folding "Python
   * indentation" and "JS hoisting" into one syntax-error tally is worse than
   * having no tally. It must come from the PROBLEM being submitted, never from
   * the active setting — the two disagree the moment the setting is changed
   * mid-sitting.
   */
  language: Language;
  pattern: string;
  difficulty: Difficulty;
  solved: boolean;
  hintsUsed: number;
  testsPassed: number;
  testsTotal: number;
  code: string;
  createdAt: string;
  /** Optional pre-solve prediction stored as JSON (retrieval loop). */
  prediction?: Prediction | null;
  /** Optional coach-emitted mistake tags stored as JSON (mistake ledger). */
  mistakeTags?: string[] | null;
}

export function insertAttempt(a: AttemptInput): void {
  insertAttemptStmt.run({
    id: a.id,
    problemId: a.problemId,
    language: a.language,
    pattern: a.pattern,
    difficulty: a.difficulty,
    solved: a.solved ? 1 : 0,
    hintsUsed: a.hintsUsed,
    testsPassed: a.testsPassed,
    testsTotal: a.testsTotal,
    code: a.code,
    createdAt: a.createdAt,
    prediction: a.prediction ? JSON.stringify(a.prediction) : null,
    mistakeTags: a.mistakeTags && a.mistakeTags.length ? JSON.stringify(a.mistakeTags) : null,
  });
}

const closenessStmt = db.prepare(`
  SELECT problemId, solved, testsPassed, testsTotal, hintsUsed, createdAt
  FROM attempts
  WHERE language = ? AND createdAt >= ?
  ORDER BY createdAt ASC
`);

/**
 * The attempt fields shared/closeness aggregates, for one language since an
 * ISO instant. Oldest first; tests and code are not read.
 */
export function getClosenessAttempts(language: Language, sinceIso: string): ClosenessAttempt[] {
  const rows = closenessStmt.all(language, sinceIso) as Array<{
    problemId: string;
    solved: number;
    testsPassed: number;
    testsTotal: number;
    hintsUsed: number;
    createdAt: string;
  }>;
  return rows.map((r) => ({ ...r, solved: !!r.solved }));
}

const historyStmt = db.prepare(`
  SELECT
    a.id, a.problemId, a.pattern, a.difficulty, a.solved,
    a.hintsUsed, a.testsPassed, a.testsTotal, a.createdAt,
    COALESCE(p.title, '(deleted problem)') AS problemTitle
  FROM attempts a
  LEFT JOIN problems p ON p.id = a.problemId
  WHERE a.language = ?
  ORDER BY a.createdAt DESC
  LIMIT ?
`);

/**
 * Recent attempts, newest first. Filtered on `attempts.language` rather than the
 * joined problem's, so an attempt whose problem was deleted still appears (the
 * LEFT JOIN and its '(deleted problem)' title exist for exactly that case).
 */
export function getHistory(language: Language, limit = 50): AttemptRecord[] {
  const rows = historyStmt.all(language, limit) as Array<{
    id: string;
    problemId: string;
    problemTitle: string;
    pattern: string;
    difficulty: string;
    solved: number;
    hintsUsed: number;
    testsPassed: number;
    testsTotal: number;
    createdAt: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    problemId: r.problemId,
    problemTitle: r.problemTitle,
    pattern: r.pattern,
    difficulty: r.difficulty as Difficulty,
    solved: r.solved === 1,
    hintsUsed: r.hintsUsed,
    testsPassed: r.testsPassed,
    testsTotal: r.testsTotal,
    createdAt: r.createdAt,
  }));
}

// -----------------------------------------------------------------------------
// Clean solves — the tier ladder's ONLY input.
// -----------------------------------------------------------------------------
// One credit = one DISTINCT problem solved with zero hints. The counting rule
// itself lives in the pure `curriculum.countCleanSolves` — these queries hand
// it raw attempt rows and do NOT pre-filter on solved/hintsUsed, so there is
// exactly one place that decides what earns credit (and it is unit-tested
// without a database). The row count is one per submit ever made, which is
// small and stays small; correctness beats a GROUP BY here.
//
// Two keyings, deliberately:
//   by TOPIC   — joins `problems`, whose `topic`/`difficulty` are authoritative
//                for the curriculum (a handful of old attempts carry a `pattern`
//                that disagrees with their problem's topic).
//   by PATTERN — reads `attempts` alone, because PatternStat is keyed on the
//                free-text pattern tag and must include patterns that are not
//                curriculum topics at all.
// -----------------------------------------------------------------------------
interface CreditRow {
  key: string;
  problemId: string;
  difficulty: string;
  solved: number;
  hintsUsed: number;
}

function foldCredits(rows: CreditRow[]): Map<string, Record<Difficulty, number>> {
  const grouped = new Map<string, AttemptCredit[]>();
  for (const r of rows) {
    const credit: AttemptCredit = {
      problemId: r.problemId,
      difficulty: r.difficulty,
      solved: r.solved === 1,
      hintsUsed: r.hintsUsed,
    };
    const bucket = grouped.get(r.key);
    if (bucket) bucket.push(credit);
    else grouped.set(r.key, [credit]);
  }
  const out = new Map<string, Record<Difficulty, number>>();
  for (const [key, credits] of grouped) out.set(key, countCleanSolves(credits));
  return out;
}

const creditsByTopicStmt = db.prepare(`
  SELECT p.topic AS key, a.problemId AS problemId, p.difficulty AS difficulty,
         a.solved AS solved, a.hintsUsed AS hintsUsed
  FROM attempts a
  JOIN problems p ON p.id = a.problemId
  WHERE p.language = ?
`);

/**
 * Distinct hint-free solves per (topic, difficulty) for ONE language. Untouched
 * topics are absent.
 *
 * Filtered on `problems.language`, matching this query's existing rule that the
 * PROBLEM is authoritative for topic/difficulty credit (a handful of old
 * attempts carry a `pattern` that disagrees with their problem's topic). The
 * ladder forks with the bank: solving 3 easy two-pointer problems in Python
 * banks nothing toward the JavaScript ladder, which is the whole point of a
 * tier that means "you can do this, in this language".
 */
export function getCleanSolvesByTopic(language: Language): Map<Topic, Record<Difficulty, number>> {
  return foldCredits(creditsByTopicStmt.all(language) as CreditRow[]) as Map<
    Topic,
    Record<Difficulty, number>
  >;
}

const creditsForTopicStmt = db.prepare(`
  SELECT p.topic AS key, a.problemId AS problemId, p.difficulty AS difficulty,
         a.solved AS solved, a.hintsUsed AS hintsUsed
  FROM attempts a
  JOIN problems p ON p.id = a.problemId
  WHERE p.language = ? AND p.topic = ?
`);

/** One topic's distinct hint-free solves per difficulty (dense, never null). */
export function getCleanSolvesForTopic(
  language: Language,
  topic: Topic
): Record<Difficulty, number> {
  const rows = creditsForTopicStmt.all(language, topic) as CreditRow[];
  return foldCredits(rows).get(topic) ?? emptyCleanSolves();
}

const creditsByPatternStmt = db.prepare(`
  SELECT pattern AS key, problemId AS problemId, difficulty AS difficulty,
         solved AS solved, hintsUsed AS hintsUsed
  FROM attempts
  WHERE language = ?
`);

/** Distinct hint-free solves per (pattern, difficulty) — PatternStat's input. */
export function getCleanSolvesByPattern(
  language: Language
): Map<string, Record<Difficulty, number>> {
  return foldCredits(creditsByPatternStmt.all(language) as CreditRow[]);
}

// -----------------------------------------------------------------------------
// Progress — derived per-pattern from attempts. `attempted`/`solved` are still
// raw attempt counts (they are honest as counts); masteryScore is the tier
// ladder's display ordinal, NOT a solve rate. See curriculum.masteryScore.
// -----------------------------------------------------------------------------
const progressStmt = db.prepare(`
  SELECT
    pattern,
    COUNT(*)                              AS attempted,
    SUM(CASE WHEN solved = 1 THEN 1 ELSE 0 END) AS solved,
    MAX(createdAt)                        AS lastSeen
  FROM attempts
  WHERE language = ?
  GROUP BY pattern
  ORDER BY pattern ASC
`);

export function getProgress(language: Language): PatternStat[] {
  const rows = progressStmt.all(language) as Array<{
    pattern: string;
    attempted: number;
    solved: number;
    lastSeen: string | null;
  }>;

  const clean = getCleanSolvesByPattern(language);

  return rows.map((r) => ({
    pattern: r.pattern,
    attempted: r.attempted,
    solved: r.solved,
    lastSeen: r.lastSeen,
    // Rounded to 2dp for display.
    masteryScore: Math.round(masteryScore(clean.get(r.pattern)) * 100) / 100,
  }));
}

// -----------------------------------------------------------------------------
// Skill state — per-topic spaced-repetition + progression (keyed on TOPIC, not
// the free `pattern` string). Feeds the deterministic scheduler.
// -----------------------------------------------------------------------------
export interface SkillRow {
  topic: Topic;
  language: Language;
  currentDifficulty: Difficulty;
  box: number;
  ease: number;
  streak: number;
  attempts: number;
  solved: number;
  hintsSum: number;
  lastResult: 'solved' | 'solved-hinted' | 'failed' | null;
  lastSeenAt: string | null;
  dueAt: string | null;
}

interface SkillStateDbRow {
  topic: string;
  language: string;
  currentDifficulty: string;
  box: number;
  ease: number;
  streak: number;
  attempts: number;
  solved: number;
  hintsSum: number;
  lastResult: string | null;
  lastSeenAt: string | null;
  dueAt: string | null;
}

function rowToSkill(r: SkillStateDbRow): SkillRow {
  return {
    topic: r.topic as Topic,
    language: toLanguage(r.language),
    currentDifficulty: r.currentDifficulty as Difficulty,
    box: r.box,
    ease: r.ease,
    streak: r.streak,
    attempts: r.attempts,
    solved: r.solved,
    hintsSum: r.hintsSum,
    lastResult: (r.lastResult as SkillRow['lastResult']) ?? null,
    lastSeenAt: r.lastSeenAt,
    dueAt: r.dueAt,
  };
}

const getAllSkillStmt = db.prepare(`SELECT * FROM skill_state WHERE language = ?`);
const getSkillStmt = db.prepare(`SELECT * FROM skill_state WHERE language = ? AND topic = ?`);

/**
 * All per-topic skill rows for ONE language (topics never practiced in that
 * language simply have no row, and the cold-start path in scheduler.service
 * already handles that).
 */
export function getSkillState(language: Language): SkillRow[] {
  const rows = getAllSkillStmt.all(language) as SkillStateDbRow[];
  return rows.map(rowToSkill);
}

export function getSkillForTopic(language: Language, topic: Topic): SkillRow | null {
  const row = getSkillStmt.get(language, topic) as SkillStateDbRow | undefined;
  return row ? rowToSkill(row) : null;
}

// Difficulty ladder helpers live in ./curriculum.js (DIFF_ORDER) — this file
// used to keep its own copy, which is how two ladders drift apart.

// Box → review interval (ms). Clean solves push the topic further out.
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BOX_INTERVALS_MS = [4 * HOUR, 1 * DAY, 3 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];

function clampEase(e: number): number {
  return Math.max(1.3, Math.min(3.0, e));
}

// CODE AND DATA ARE COUPLED HERE. `skill_state` is keyed on (topic, language)
// as of the multi-language migration, and an ON CONFLICT target must name a
// real unique index: this statement throws `ON CONFLICT clause does not match
// any PRIMARY KEY or UNIQUE constraint` against the OLD single-column key, and
// the old statement would upsert into the wrong row against the new one. A
// rollback therefore has to revert both together — reverting the code alone is
// not a smaller, safer step.
const upsertSkillStmt = db.prepare(`
  INSERT INTO skill_state (
    topic, language, currentDifficulty, box, ease, streak, attempts, solved, hintsSum,
    lastResult, lastSeenAt, dueAt
  ) VALUES (
    @topic, @language, @currentDifficulty, @box, @ease, @streak, @attempts, @solved, @hintsSum,
    @lastResult, @lastSeenAt, @dueAt
  )
  ON CONFLICT(topic, language) DO UPDATE SET
    currentDifficulty = @currentDifficulty,
    box               = @box,
    ease              = @ease,
    streak            = @streak,
    attempts          = @attempts,
    solved            = @solved,
    hintsSum          = @hintsSum,
    lastResult        = @lastResult,
    lastSeenAt        = @lastSeenAt,
    dueAt             = @dueAt
`);

/** The bits of the attempt itself that near-miss forgiveness needs. */
export interface SkillAttemptInfo {
  problemId: string;
  testsPassed: number;
  testsTotal: number;
}

interface NearMissHoldRow {
  problemId: string;
  heldAt: string;
  box: number;
  ease: number;
  streak: number;
}

const getHoldStmt = db.prepare(`SELECT * FROM near_miss_holds WHERE language = ? AND topic = ?`);
const putHoldStmt = db.prepare(`
  INSERT INTO near_miss_holds (language, topic, problemId, heldAt, box, ease, streak)
  VALUES (@language, @topic, @problemId, @heldAt, @box, @ease, @streak)
  ON CONFLICT(language, topic) DO UPDATE SET
    problemId = @problemId, heldAt = @heldAt, box = @box, ease = @ease, streak = @streak
`);
const dropHoldStmt = db.prepare(`DELETE FROM near_miss_holds WHERE language = ? AND topic = ?`);

/**
 * NEAR-MISS FORGIVENESS, decided at SOLVE time.
 *
 * A failed submit resets the topic's box and streak and dings its ease — a
 * lapse. But most real misses are near misses (shared/closeness: at least
 * NEAR_MISS_THRESHOLD of the hidden tests passing): the idea was right and a
 * `slice(l, r - l + 1)` sank it. When the player then finds and fixes that bug
 * on the same problem the same day, calling it a lapse undersells them.
 *
 * Why at solve time rather than "make a near miss softer when recorded": at
 * record time we do not yet know whether it gets fixed, and a near miss that is
 * never fixed IS a lapse. So the miss is recorded exactly as before (box 0,
 * streak 0, ease down — the topic still resurfaces), and the numbers from just
 * BEFORE it are parked in `near_miss_holds`. Then:
 *
 *   * a later solve of the SAME problem on the SAME local day restores them,
 *     and the solve is applied on top as usual (clean: +1; hinted: hold) — so
 *     the near miss never happened as far as box, streak and ease go;
 *   * further near misses on that problem that day keep the ORIGINAL hold;
 *   * a real miss (below the threshold) on it drops the hold: that lapse stands;
 *   * an attempt at any other problem in the topic, or any attempt on a later
 *     day, drops it too: the near miss was not fixed in time and stays a lapse.
 *
 * The review queue is deliberately untouched here: the near miss still queues
 * the problem, and review-ladder's same-day partial credit handles the climb.
 * (There is no difficulty demotion to undo — the working difficulty is derived
 * from distinct clean solves, which a failure never removes.)
 *
 * Returns the restored numbers when a solve cashes in a hold, else null.
 */
function nearMissHold(
  language: Language,
  topic: Topic,
  attempt: SkillAttemptInfo,
  solved: boolean,
  nowMs: number,
  current: { box: number; ease: number; streak: number }
): { box: number; ease: number; streak: number } | null {
  const tz = todayTz();
  const row = getHoldStmt.get(language, topic) as NearMissHoldRow | undefined;
  const live =
    row && row.problemId === attempt.problemId && localDay(Date.parse(row.heldAt), tz) === localDay(nowMs, tz)
      ? row
      : null;
  if (row && !live) dropHoldStmt.run(language, topic);

  if (solved) {
    if (!live) return null;
    dropHoldStmt.run(language, topic);
    return { box: live.box, ease: live.ease, streak: live.streak };
  }
  if (!isNearMiss({ solved, testsPassed: attempt.testsPassed, testsTotal: attempt.testsTotal })) {
    if (live) dropHoldStmt.run(language, topic);
    return null;
  }
  if (!live) {
    putHoldStmt.run({ language, topic, problemId: attempt.problemId, heldAt: new Date(nowMs).toISOString(), ...current });
  }
  return null;
}

/**
 * Apply one attempt's outcome to a topic's spaced-repetition state.
 * - solved & no hints → box up, streak++, ease up, dueAt pushed out.
 * - solved with hints → hold (box unchanged, mild ease penalty), reschedule.
 * - failed → box reset to 0, dueAt now, streak 0, ease penalty.
 * - …unless it was a near miss fixed the same day (pass `attempt`): see
 *   `nearMissHold`, which restores the pre-miss numbers at solve time.
 *
 * `currentDifficulty` is NOT set from `box` any more. It is DERIVED from the
 * tier ladder — the difficulty above the highest completed tier — so it is a
 * pure function of distinct hint-free solves and cannot be walked up by
 * re-submitting a solution that already passes. (Box keeps its real job:
 * choosing the review interval.) The column is now a cache of that derivation,
 * kept only so readers that already have a SkillRow don't need a second query.
 *
 * MUST be called AFTER the attempt row is inserted — the derivation counts it.
 * The topic is chosen because problem.topic is in hand at submit time, and the
 * language must come from that same problem: a submit updates the ladder of the
 * language the problem was written in, never the one currently selected.
 */
export function updateSkillOnAttempt(
  language: Language,
  topic: Topic,
  solved: boolean,
  hintsUsed: number,
  attempt?: SkillAttemptInfo
): void {
  const prev = getSkillForTopic(language, topic);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const currentDifficulty: Difficulty = workingDifficulty(
    tierLevel(getCleanSolvesForTopic(language, topic))
  );
  let box = prev?.box ?? 0;
  let ease = prev?.ease ?? 2.5;
  let streak = prev?.streak ?? 0;

  // Near-miss forgiveness — see `nearMissHold` above for the full rule.
  if (attempt) {
    const hold = nearMissHold(language, topic, attempt, solved, nowMs, { box, ease, streak });
    if (hold) ({ box, ease, streak } = hold);
  }
  const attempts = (prev?.attempts ?? 0) + 1;
  const solvedCount = (prev?.solved ?? 0) + (solved ? 1 : 0);
  const hintsSum = (prev?.hintsSum ?? 0) + hintsUsed;
  let lastResult: SkillRow['lastResult'];
  let dueMs: number;

  if (solved && hintsUsed === 0) {
    lastResult = 'solved';
    box = box + 1;
    streak = streak + 1;
    ease = clampEase(ease + 0.1);
    const idx = Math.min(box, BOX_INTERVALS_MS.length - 1);
    dueMs = nowMs + BOX_INTERVALS_MS[idx];
  } else if (solved) {
    // Solved but needed hints — hold the box, reschedule soon-ish.
    lastResult = 'solved-hinted';
    ease = clampEase(ease - 0.05);
    const idx = Math.min(box, BOX_INTERVALS_MS.length - 1);
    dueMs = nowMs + BOX_INTERVALS_MS[idx];
  } else {
    // Failed — reset and resurface immediately.
    lastResult = 'failed';
    box = 0;
    streak = 0;
    ease = clampEase(ease - 0.2);
    dueMs = nowMs;
  }

  upsertSkillStmt.run({
    topic,
    language,
    currentDifficulty,
    box,
    ease,
    streak,
    attempts,
    solved: solvedCount,
    hintsSum,
    lastResult,
    lastSeenAt: nowIso,
    dueAt: new Date(dueMs).toISOString(),
  });
}

// -----------------------------------------------------------------------------
// Bank / attempt helpers used by the adaptive generator.
// -----------------------------------------------------------------------------
const bankTitlesStmt = db.prepare(`SELECT title FROM problems WHERE language = ? AND topic = ?`);

/**
 * All banked problem titles for a language+topic — used as `avoidTitles` for
 * variations. Language-scoped so a fresh Python bank isn't told to avoid the
 * titles of 35 JavaScript problems the user has never seen in Python.
 */
export function getBankTitles(language: Language, topic: Topic): string[] {
  const rows = bankTitlesStmt.all(language, topic) as Array<{ title: string }>;
  return rows.map((r) => r.title);
}

const recentProblemDigestsStmt = db.prepare(`
  SELECT title, prompt
  FROM problems
  WHERE language = ? AND topic = ?
  ORDER BY createdAt DESC
  LIMIT ?
`);

/**
 * Recent problem statements for a topic. Used to steer the generator away from
 * re-serving the same algorithmic shape in a new costume — avoiding titles alone
 * only stops repeated NAMES, not repeated algorithms.
 */
export function getRecentProblemDigests(
  language: Language,
  topic: Topic,
  limit = 4
): Array<{ title: string; prompt: string }> {
  return recentProblemDigestsStmt.all(language, topic, limit) as Array<{
    title: string;
    prompt: string;
  }>;
}

const recentSolvedStmt = db.prepare(`
  SELECT p.*
  FROM attempts a
  JOIN problems p ON p.id = a.problemId
  WHERE p.language = ? AND p.topic = ? AND a.solved = 1
  ORDER BY a.createdAt DESC
  LIMIT 1
`);

/** The most recently solved problem for a language+topic (seed for a variation). */
export function getRecentSolvedProblem(
  language: Language,
  topic: Topic
): ProblemRecord | null {
  const row = recentSolvedStmt.get(language, topic) as ProblemRow | undefined;
  return row ? rowToProblem(row) : null;
}

// -----------------------------------------------------------------------------
// Answer reveals — the honesty ledger behind "show me the answer".
// -----------------------------------------------------------------------------
// Revealing the reference solution is always allowed and always costs the clean
// solve. The record lives here rather than in the client's `hintsUsed` counter
// so that a reload, a second tab, or a hand-rolled POST cannot launder a
// revealed problem back into tier credit.
const markRevealedStmt = db.prepare(`
  INSERT INTO revealed_solutions (problemId, revealedAt) VALUES (?, ?)
  ON CONFLICT(problemId) DO NOTHING
`);

/** Record that the reference solution was shown for this problem (idempotent). */
export function markSolutionRevealed(problemId: string): void {
  markRevealedStmt.run(problemId, new Date().toISOString());
}

const isRevealedStmt = db.prepare(`SELECT 1 AS hit FROM revealed_solutions WHERE problemId = ?`);

/** True once the answer has been revealed for this problem. */
export function isSolutionRevealed(problemId: string): boolean {
  return !!isRevealedStmt.get(problemId);
}

// -----------------------------------------------------------------------------
// Sessions — one row per grind sitting (persisted so a refresh resumes).
// -----------------------------------------------------------------------------
export interface SessionRow {
  id: string;
  /** The language this sitting started in — it schedules in that one throughout. */
  language: Language;
  createdAt: string;
  plan: SessionPlan;
  served: number;
  lastTopic: Topic | null;
  /** The `served` count at which this sitting's last review went out (null = none). */
  lastReviewServed: number | null;
  /** The `served` count at which this sitting's last sprinkle went out (null = none). */
  lastSprinkleServed: number | null;
  /** 'just' = a guided "Just grind" session (fixed slots); null = an open-ended grind. */
  mode: string | null;
  /** Everything served this sitting, in order (variety + the done summary read it). */
  servedLog: ServedLogEntry[];
}

export interface ServedLogEntry {
  problemId: string;
  topic: Topic;
  kind: string;
}

interface SessionDbRow {
  id: string;
  language: string;
  createdAt: string;
  plan: string;
  served: number;
  lastTopic: string | null;
  lastReviewServed: number | null;
  lastSprinkleServed: number | null;
  mode: string | null;
  servedLog: string | null;
}

const insertSessionStmt = db.prepare(`
  INSERT INTO sessions (id, language, createdAt, plan, served, lastTopic, mode, servedLog)
  VALUES (?, ?, ?, ?, 0, NULL, ?, '[]')
`);

/**
 * Open a grind sitting in a language. Stored rather than re-read from settings
 * on every `/next`, so flipping the global setting mid-sitting cannot hand the
 * player a problem in a language the session's plan was never built for.
 */
export function createSession(language: Language, id: string, plan: SessionPlan, mode: string | null = null): void {
  insertSessionStmt.run(id, language, new Date().toISOString(), JSON.stringify(plan), mode);
}

const getSessionStmt = db.prepare(`SELECT * FROM sessions WHERE id = ?`);

/** One sitting by id — no language parameter; the row reports its own. */
export function getSession(id: string): SessionRow | null {
  const row = getSessionStmt.get(id) as SessionDbRow | undefined;
  if (!row) return null;
  let plan: SessionPlan;
  try {
    plan = JSON.parse(row.plan) as SessionPlan;
  } catch {
    plan = { theme: 'Adaptive practice', coachIntro: '', focus: [] };
  }
  return {
    id: row.id,
    language: toLanguage(row.language),
    createdAt: row.createdAt,
    plan,
    served: row.served,
    lastTopic: (row.lastTopic as Topic | null) ?? null,
    lastReviewServed: row.lastReviewServed ?? null,
    lastSprinkleServed: row.lastSprinkleServed ?? null,
    mode: row.mode ?? null,
    servedLog: parseServedLog(row.servedLog),
  };
}

function parseServedLog(raw: string | null): ServedLogEntry[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as ServedLogEntry[]) : [];
  } catch {
    return [];
  }
}

const bumpSessionStmt = db.prepare(`
  UPDATE sessions
  SET served = served + 1, lastTopic = @lastTopic,
      lastReviewServed = CASE WHEN @review THEN served + 1 ELSE lastReviewServed END,
      lastSprinkleServed = CASE WHEN @sprinkle THEN served + 1 ELSE lastSprinkleServed END,
      servedLog = json_insert(COALESCE(servedLog, '[]'), '$[#]', json(@entry))
  WHERE id = @id
`);

/**
 * Record that a problem was served in this session: increments the count,
 * tracks the last topic, and where the last review / sprinkle went out — the
 * scheduler's per-sitting review cap (reviewAllowed) and sprinkle cadence
 * (sprinkleDue) read those back.
 */
export function bumpSession(
  id: string,
  lastTopic: Topic,
  review = false,
  sprinkle = false,
  served?: { problemId: string; kind: string }
): void {
  const entry = JSON.stringify({ problemId: served?.problemId ?? '', topic: lastTopic, kind: served?.kind ?? '' });
  bumpSessionStmt.run({ lastTopic, review: review ? 1 : 0, sprinkle: sprinkle ? 1 : 0, id, entry });
}

// -----------------------------------------------------------------------------
// Interview loops (Phase H2) — target interview days. Here, not in a store of
// their own, because the review ladder below reads the nearest one on every
// write (the spacing cap) and db.ts must not import a module that imports it.
// -----------------------------------------------------------------------------
interface LoopDbRow {
  id: string;
  company: string;
  date: string;
  rounds: string;
  postingId: string | null;
  postingTitle: string | null;
  aiFocus?: number | null;
  fullstackFocus?: number | null;
  createdAt: string;
}

function toLoop(r: LoopDbRow): InterviewLoop {
  let rounds: RoundType[] = [];
  try {
    const raw = JSON.parse(r.rounds) as unknown;
    if (Array.isArray(raw)) rounds = raw.filter(isRoundType);
  } catch {
    /* a corrupt row reads as no rounds */
  }
  // The column is NOT NULL: an undated loop is stored as ''.
  return {
    id: r.id,
    company: r.company,
    date: r.date || null,
    rounds,
    postingId: r.postingId,
    postingTitle: r.postingTitle,
    aiFocus: r.aiFocus === 1,
    fullstackFocus: r.fullstackFocus === 1,
    createdAt: r.createdAt,
  };
}

let loopStmts: ReturnType<typeof prepareLoops> | null = null;
function prepareLoops() {
  return {
    list: db.prepare(`SELECT * FROM interview_loops ORDER BY (date = '') ASC, date ASC, createdAt ASC`),
    get: db.prepare(`SELECT * FROM interview_loops WHERE id = ?`),
    insert: db.prepare(`
      INSERT INTO interview_loops (id, company, date, rounds, postingId, postingTitle, aiFocus, fullstackFocus, createdAt, updatedAt)
      VALUES (@id, @company, @date, @rounds, @postingId, @postingTitle, @aiFocus, @fullstackFocus, @now, @now)
    `),
    update: db.prepare(`
      UPDATE interview_loops SET company = @company, date = @date, rounds = @rounds,
        postingId = @postingId, postingTitle = @postingTitle, aiFocus = @aiFocus, fullstackFocus = @fullstackFocus, updatedAt = @now
      WHERE id = @id
    `),
    remove: db.prepare(`DELETE FROM interview_loops WHERE id = ?`),
  };
}
const LS = () => (loopStmts ??= prepareLoops());

export function listLoops(): InterviewLoop[] {
  return (LS().list.all() as LoopDbRow[]).map(toLoop);
}

export function getLoop(id: string): InterviewLoop | null {
  const r = LS().get.get(id) as LoopDbRow | undefined;
  return r ? toLoop(r) : null;
}

export interface LoopFields {
  company: string;
  /** null = not booked yet. */
  date: string | null;
  rounds: RoundType[];
  postingId: string | null;
  postingTitle: string | null;
  aiFocus?: boolean;
  fullstackFocus?: boolean;
}

function loopParams(id: string, f: LoopFields, now: Date) {
  return {
    id,
    ...f,
    date: f.date ?? '',
    rounds: JSON.stringify(f.rounds),
    aiFocus: f.aiFocus ? 1 : 0,
    fullstackFocus: f.fullstackFocus ? 1 : 0,
    now: now.toISOString(),
  };
}

export function insertLoop(id: string, f: LoopFields, now = new Date()): InterviewLoop {
  LS().insert.run(loopParams(id, f, now));
  return getLoop(id)!;
}

export function updateLoop(id: string, f: LoopFields, now = new Date()): InterviewLoop | null {
  const res = LS().update.run(loopParams(id, f, now));
  return res.changes ? getLoop(id) : null;
}

export function deleteLoop(id: string): boolean {
  return LS().remove.run(id).changes > 0;
}

/**
 * The spacing deadline: local midnight starting the nearest loop's final-review
 * day, or null with no upcoming loop. Every SRS write caps its due date here
 * (shared/loops.capDueAtMs). Never throws — a broken read means "no cap".
 */
export function loopDeadlineMs(nowMs = Date.now()): number | null {
  try {
    const tz = todayTz();
    const today = localDay(nowMs, tz);
    const loop = nearestLoop(listLoops(), today);
    const fr = loop ? finalReviewDay(loop.date, today) : null;
    return fr ? dayStartMs(fr, tz) : null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Review queue — spaced re-solve of failed / hint-assisted problems (retrieval
// loop). An item is "due" when clearedAt IS NULL and dueAt <= now. The spacing
// rule itself is pure and lives in review-ladder.ts: a miss puts the item on
// rung 0, a clean solve on a LATER day climbs a rung (1 → 3 → 7 → 14 days) and
// clears it only at the top, a lapse drops one rung, a same-day solve changes
// nothing, and a skip pushes dueAt out without counting as a miss.
// -----------------------------------------------------------------------------
export type ReviewReason = 'failed' | 'hinted';

const getReviewStmt = db.prepare(`SELECT * FROM review_queue WHERE problemId = ?`);
interface ReviewDbRow {
  problemId: string;
  reason: string;
  dueAt: string;
  attempts: number;
  clearedAt: string | null;
  createdAt: string;
  rung: number | null;
  lastMissAt: string | null;
  lastCreditAt: string | null;
}

function ladderRow(r: ReviewDbRow): LadderRow {
  // Rows from before the ladder carry no lastMissAt: their miss was on an
  // earlier day by construction, which is what null means to the ladder.
  return { rung: r.rung ?? 0, lastMissAt: r.lastMissAt, clearedAt: r.clearedAt, dueAt: r.dueAt, lastCreditAt: r.lastCreditAt ?? null };
}

const insertReviewStmt = db.prepare(`
  INSERT INTO review_queue (problemId, reason, dueAt, attempts, clearedAt, createdAt, rung, lastMissAt, lastCreditAt)
  VALUES (@problemId, @reason, @dueAt, 0, NULL, @createdAt, @rung, @lastMissAt, @lastCreditAt)
`);
const moveReviewStmt = db.prepare(`
  UPDATE review_queue
  SET reason = COALESCE(@reason, reason), attempts = attempts + @missed, dueAt = @dueAt,
      clearedAt = @clearedAt, rung = @rung, lastMissAt = @lastMissAt, lastCreditAt = @lastCreditAt
  WHERE problemId = @problemId
`);

/**
 * A miss or an assisted solve: queue the problem, or (already queued) record
 * the lapse on the ladder. A cleared row re-enters at the bottom rung.
 */
export function enqueueReview(problemId: string, reason: ReviewReason, nowMs = Date.now()): void {
  const existing = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  const move = ladderOnMiss(existing ? ladderRow(existing) : null, nowMs, todayTz(), loopDeadlineMs(nowMs));
  if (!existing) {
    insertReviewStmt.run({ problemId, reason, dueAt: move.dueAt, createdAt: new Date(nowMs).toISOString(), rung: move.rung, lastMissAt: move.lastMissAt, lastCreditAt: move.lastCreditAt });
    return;
  }
  moveReviewStmt.run({ problemId, reason, missed: 1, ...move });
}

/** A missed review re-attempt. Same rule as enqueueReview; kept for its callers. */
export function bumpReviewOnFail(problemId: string, nowMs = Date.now()): void {
  const existing = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  enqueueReview(problemId, existing?.reason === 'hinted' ? 'hinted' : 'failed', nowMs);
}

const snoozeReviewStmt = db.prepare(`
  UPDATE review_queue SET dueAt = @dueAt
  WHERE problemId = @problemId AND clearedAt IS NULL AND dueAt <= @now
`);

/**
 * A due review the player skipped ("Next" without submitting): push dueAt out
 * by its rung so the queue can move on. Without this a skip changed nothing,
 * getDueReview kept returning the same earliest row, and one unwanted problem
 * blocked every other review and all normal scheduling behind it.
 *
 * Not a miss — the rung does not move. Only a live row that is due right now is
 * touched; a cleared row, or one a failed submit already pushed out, is left
 * alone, so a skip can never stack on top of a verdict. Returns whether a row
 * was snoozed.
 */
export function snoozeReview(problemId: string): boolean {
  const existing = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  if (!existing || existing.clearedAt !== null) return false;
  const nowMs = Date.now();
  const dueAt = ladderSnoozeDue(ladderRow(existing), nowMs, loopDeadlineMs(nowMs));
  // The due check lives in the WHERE so it is made against the row as it is at
  // write time, not as it was when read above.
  const res = snoozeReviewStmt.run({ problemId, dueAt, now: new Date(nowMs).toISOString() });
  return res.changes > 0;
}

/**
 * A clean unaided solve of a queued problem: climb one rung (or clear at the
 * top). The first solve on the same local day as the miss climbs one rung but
 * never clears; later same-day solves, and a later-day solve before the item
 * was due, change nothing — see review-ladder.ts. No-op if not queued.
 */
export function clearReview(problemId: string, nowMs = Date.now()): void {
  const existing = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  if (!existing) return;
  const move = ladderOnCleanSolve(ladderRow(existing), nowMs, todayTz(), loopDeadlineMs(nowMs));
  if (move) moveReviewStmt.run({ problemId, reason: null, missed: 0, ...move });
}

/** The review row's ladder state, for tests and the UI. */
export function getReviewRow(problemId: string): (LadderRow & { attempts: number }) | null {
  const r = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  return r ? { ...ladderRow(r), attempts: r.attempts } : null;
}

const submitsSinceStmt = db.prepare(`SELECT COUNT(*) AS n FROM attempts WHERE problemId = ? AND createdAt >= ?`);

/** Grind submits of one problem since an instant (the soft Submit cap counts today's). */
export function countSubmitsSince(problemId: string, sinceIso: string): number {
  return (submitsSinceStmt.get(problemId, sinceIso) as { n: number }).n;
}

// The two review READS join `problems` — the queue itself is keyed on problemId
// and needs no language column, but "what should I be served next" must not
// reach across languages. A JS problem surfacing mid-Python-sitting would be
// served through the Python harness and fail for reasons that teach nothing.
// (INNER JOIN also drops rows whose problem was deleted, which the scheduler
// would only have discarded a step later anyway.)
const dueReviewStmt = db.prepare(`
  SELECT r.problemId AS problemId, r.reason AS reason, r.attempts AS attempts
  FROM review_queue r
  JOIN problems p ON p.id = r.problemId
  WHERE p.language = ? AND r.clearedAt IS NULL AND r.dueAt <= ?
  ORDER BY r.dueAt ASC
  LIMIT 1
`);

export interface DueReview {
  problemId: string;
  reason: ReviewReason;
  attempts: number;
}

/** The earliest due, un-cleared review item in this language, or null. */
export function getDueReview(language: Language): DueReview | null {
  const row = dueReviewStmt.get(language, new Date().toISOString()) as
    | { problemId: string; reason: string; attempts: number }
    | undefined;
  if (!row) return null;
  return {
    problemId: row.problemId,
    reason: row.reason === 'hinted' ? 'hinted' : 'failed',
    attempts: row.attempts,
  };
}

const dueReviewsStmt = db.prepare(`
  SELECT r.problemId AS problemId, r.dueAt AS dueAt, p.topic AS topic,
         p.difficulty AS difficulty, p.title AS title
  FROM review_queue r
  JOIN problems p ON p.id = r.problemId
  WHERE p.language = ? AND r.clearedAt IS NULL AND r.dueAt <= ?
  ORDER BY r.dueAt ASC
  LIMIT ?
`);

export interface DueReviewRow {
  problemId: string;
  dueAt: string;
  topic: Topic;
  difficulty: Difficulty;
  title: string;
}

/** Every due, un-cleared review item in this language, earliest first (for the coach brain). */
export function getDueReviews(language: Language, limit = 10): DueReviewRow[] {
  return dueReviewsStmt.all(language, new Date().toISOString(), limit) as DueReviewRow[];
}

const reviewDueCountStmt = db.prepare(`
  SELECT COUNT(*) AS n
  FROM review_queue r
  JOIN problems p ON p.id = r.problemId
  WHERE p.language = ? AND r.clearedAt IS NULL AND r.dueAt <= ?
`);

/** How many review items are currently due in this language. */
export function getReviewDueCount(language: Language): number {
  return (reviewDueCountStmt.get(language, new Date().toISOString()) as { n: number }).n;
}

/** Whether a problem currently has a live (un-cleared) review row. */
export function isReviewQueued(problemId: string): boolean {
  const row = getReviewStmt.get(problemId) as ReviewDbRow | undefined;
  return !!row && row.clearedAt === null;
}

// -----------------------------------------------------------------------------
// code_translations — the one language-bound thing in a shared study corpus
// -----------------------------------------------------------------------------
// Lesson and primer PROSE is language-free by construction, so the corpus is
// written once and only its snippets fork. `sourceId` addresses both corpora
// with the `lesson:<lessons.id>` / `primer:<pattern>` prefix convention the
// lessons table already uses for `mistake:` / `walkthrough:`.
//
// Reads here are OVERLAYS, not partitions: a miss falls back to the stored
// corpus-language snippet rather than failing. That fallback is the whole
// reason a half-translated topic is merely half-translated instead of a feed
// full of empty code blocks.
const getTranslationStmt = db.prepare(`
  SELECT code FROM code_translations WHERE sourceId = ? AND language = ?
`);

const putTranslationStmt = db.prepare(`
  INSERT INTO code_translations (sourceId, language, code, createdAt)
  VALUES (@sourceId, @language, @code, @createdAt)
  ON CONFLICT(sourceId, language) DO UPDATE SET code = @code, createdAt = @createdAt
`);

const translatedIdsStmt = db.prepare(`
  SELECT sourceId FROM code_translations WHERE language = ?
`);

/** The `code_translations.sourceId` for a lesson row. */
export function lessonSourceId(lessonId: string): string {
  return `lesson:${lessonId}`;
}

/** The `code_translations.sourceId` for a primer card. */
export function primerSourceId(pattern: string): string {
  return `primer:${pattern}`;
}

/** One translated snippet, or null when this language has none for that source. */
export function getCodeTranslation(language: Language, sourceId: string): string | null {
  const row = getTranslationStmt.get(sourceId, language) as { code: string } | undefined;
  return row ? row.code : null;
}

/** Every sourceId already translated into `language` — the "what is missing" set. */
export function getTranslatedSourceIds(language: Language): Set<string> {
  const rows = translatedIdsStmt.all(language) as Array<{ sourceId: string }>;
  return new Set(rows.map((r) => r.sourceId));
}

/**
 * Store a batch of translations in ONE transaction.
 *
 * A batch is one topic's worth of snippets from one API call, and it is written
 * all-or-nothing so a crash mid-write cannot leave a topic where the primer
 * reads Python and half its lessons read JavaScript.
 */
export const putCodeTranslations = db.transaction(
  (language: Language, rows: Array<{ sourceId: string; code: string }>): number => {
    const createdAt = new Date().toISOString();
    let written = 0;
    for (const row of rows) {
      if (!row.sourceId || !row.code.trim()) continue;
      putTranslationStmt.run({ sourceId: row.sourceId, language, code: row.code, createdAt });
      written++;
    }
    return written;
  }
);

/**
 * Overlay a corpus snippet with this language's translation.
 *
 * CORPUS_LANGUAGE short-circuits: the stored snippet IS the corpus-language
 * snippet, so JavaScript reads exactly the bytes it read before this function
 * existed — no query, no chance of a backfilled row disagreeing with the row it
 * was copied from. Every other language falls back to the same stored snippet
 * when it has no translation yet.
 */
function overlayCode(language: Language, sourceId: string, stored: string | undefined): string | undefined {
  if (language === CORPUS_LANGUAGE) return stored;
  if (!stored) return stored; // nothing to translate; nothing to overlay
  return getCodeTranslation(language, sourceId) ?? stored;
}

// -----------------------------------------------------------------------------
// Pattern primers — cached per-pattern cheat-sheet cards.
// -----------------------------------------------------------------------------
const getPrimerStmt = db.prepare(`SELECT data FROM pattern_primers WHERE pattern = ?`);

/**
 * A primer card with its `template` overlaid for `language`.
 *
 * `language` is required and leading like every other language-aware accessor,
 * but it means something weaker here: the card is SHARED and only its skeleton
 * forks. Write paths that are about to store what they read (deriving lesson 0
 * from a primer, grounding a generated lesson) must pass CORPUS_LANGUAGE, or a
 * translated skeleton gets written back into the shared corpus.
 */
export function getPrimer(language: Language, pattern: string): Primer | null {
  const row = getPrimerStmt.get(pattern) as { data: string } | undefined;
  if (!row) return null;
  try {
    const primer = JSON.parse(row.data) as Primer;
    const template = overlayCode(language, primerSourceId(pattern), primer.template);
    return template === primer.template ? primer : { ...primer, template: template ?? '' };
  } catch {
    return null;
  }
}

const insertPrimerStmt = db.prepare(`
  INSERT INTO pattern_primers (pattern, data, createdAt)
  VALUES (@pattern, @data, @createdAt)
  ON CONFLICT(pattern) DO UPDATE SET data = @data, createdAt = @createdAt
`);

export function insertPrimer(primer: Primer): void {
  insertPrimerStmt.run({
    pattern: primer.pattern,
    data: JSON.stringify(primer),
    createdAt: new Date().toISOString(),
  });
}

const primerPatternsStmt = db.prepare(`SELECT pattern FROM pattern_primers ORDER BY pattern ASC`);

/** Topics/patterns that already have a cached primer (for the library page). */
export function getPrimerPatterns(): string[] {
  const rows = primerPatternsStmt.all() as Array<{ pattern: string }>;
  return rows.map((r) => r.pattern);
}

// -----------------------------------------------------------------------------
// Study — lesson tracks, lesson bodies, read receipts.
// Tracks and lessons are write-once caches (an upsert only ever rewrites the
// same generated content); reads are the only mutable state.
// -----------------------------------------------------------------------------
const getTrackStmt = db.prepare(`SELECT outline FROM lesson_tracks WHERE topic = ?`);

/** The cached outline for a topic's reading track, or null if never generated. */
export function getTrackOutline(topic: Topic): TrackOutlineItem[] | null {
  const row = getTrackStmt.get(topic) as { outline: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.outline);
    return Array.isArray(parsed) ? (parsed as TrackOutlineItem[]) : null;
  } catch {
    return null;
  }
}

const insertTrackStmt = db.prepare(`
  INSERT INTO lesson_tracks (topic, outline, createdAt)
  VALUES (@topic, @outline, @createdAt)
  ON CONFLICT(topic) DO UPDATE SET outline = @outline, createdAt = @createdAt
`);

export function insertTrackOutline(topic: Topic, outline: TrackOutlineItem[]): void {
  insertTrackStmt.run({
    topic,
    outline: JSON.stringify(outline),
    createdAt: new Date().toISOString(),
  });
}

const allTracksStmt = db.prepare(`SELECT topic, outline FROM lesson_tracks`);

/** Every cached track outline, keyed by topic (the Study feed plans over these). */
export function getAllTrackOutlines(): Map<Topic, TrackOutlineItem[]> {
  const rows = allTracksStmt.all() as Array<{ topic: string; outline: string }>;
  const out = new Map<Topic, TrackOutlineItem[]>();
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.outline);
      if (Array.isArray(parsed)) out.set(r.topic as Topic, parsed as TrackOutlineItem[]);
    } catch {
      // Corrupt row — treat the track as ungenerated so it can be rebuilt.
    }
  }
  return out;
}

const getLessonStmt = db.prepare(`SELECT data FROM lessons WHERE id = ?`);

/**
 * One lesson with its `code` snippet overlaid for `language`.
 *
 * See getPrimer: the row is shared, only the snippet forks, and a write path
 * about to re-store what it read must ask for CORPUS_LANGUAGE.
 */
export function getLesson(language: Language, id: string): Lesson | null {
  const row = getLessonStmt.get(id) as { data: string } | undefined;
  if (!row) return null;
  try {
    const lesson = JSON.parse(row.data) as Lesson;
    const code = overlayCode(language, lessonSourceId(id), lesson.code);
    return code === lesson.code ? lesson : { ...lesson, code };
  } catch {
    return null;
  }
}

const insertLessonStmt = db.prepare(`
  INSERT INTO lessons (id, topic, kind, seq, title, data, createdAt)
  VALUES (@id, @topic, @kind, @seq, @title, @data, @createdAt)
  ON CONFLICT(id) DO UPDATE SET
    topic = @topic, kind = @kind, seq = @seq, title = @title, data = @data
`);

export function insertLesson(lesson: Lesson): void {
  insertLessonStmt.run({
    id: lesson.id,
    topic: lesson.topic,
    kind: lesson.kind,
    seq: lesson.seq,
    title: lesson.title,
    data: JSON.stringify(lesson),
    createdAt: new Date().toISOString(),
  });
}

const lessonsByTopicStmt = db.prepare(`
  SELECT id, data FROM lessons WHERE topic = ? ORDER BY seq ASC
`);

export function getLessonsByTopic(language: Language, topic: Topic): Lesson[] {
  const rows = lessonsByTopicStmt.all(topic) as Array<{ id: string; data: string }>;
  const out: Lesson[] = [];
  for (const r of rows) {
    try {
      const lesson = JSON.parse(r.data) as Lesson;
      const code = overlayCode(language, lessonSourceId(r.id), lesson.code);
      out.push(code === lesson.code ? lesson : { ...lesson, code });
    } catch {
      // Skip an unparseable row rather than breaking the whole feed.
    }
  }
  return out;
}

/**
 * Every translatable snippet a topic owns, in the language the corpus is
 * WRITTEN in — the input side of a translation batch.
 *
 * Deliberately not built from getLessonsByTopic + getPrimer: those are the
 * overlaid read path, and feeding an already-overlaid snippet back into a
 * translation would re-translate Python from Python. This reads the stored
 * bytes and nothing else.
 *
 * The primer template comes first because it is the skeleton the topic's
 * lessons refer back to, and a batch that translates it alongside them is what
 * keeps the topic internally consistent.
 */
export function getCorpusSnippets(topic: Topic): Array<{ sourceId: string; code: string }> {
  const out: Array<{ sourceId: string; code: string }> = [];

  const primerRow = getPrimerStmt.get(topic) as { data: string } | undefined;
  if (primerRow) {
    try {
      const primer = JSON.parse(primerRow.data) as Primer;
      if (primer.template?.trim()) {
        out.push({ sourceId: primerSourceId(topic), code: primer.template });
      }
    } catch {
      // Corrupt row — nothing to translate.
    }
  }

  const rows = lessonsByTopicStmt.all(topic) as Array<{ id: string; data: string }>;
  for (const r of rows) {
    try {
      const lesson = JSON.parse(r.data) as Lesson;
      if (lesson.code?.trim()) out.push({ sourceId: lessonSourceId(r.id), code: lesson.code });
    } catch {
      // Corrupt row — skip it.
    }
  }

  return out;
}

const lessonMetaStmt = db.prepare(`
  SELECT id, topic, kind, seq, title FROM lessons ORDER BY topic ASC, seq ASC
`);

/**
 * Lightweight row for planning — avoids parsing every lesson body per request.
 * Defined in the pure planner module (study.order) and re-exported here so the
 * query helpers below can name their return type.
 */
export type { LessonMeta } from './study.order.js';

/** Every cached lesson's metadata — the `cached` flag the Study planner works from. */
export function getCachedLessonMeta(): LessonMeta[] {
  const rows = lessonMetaStmt.all() as Array<{
    id: string;
    topic: string;
    kind: string;
    seq: number;
    title: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    topic: r.topic as Topic,
    kind: r.kind as LessonKind,
    seq: r.seq,
    title: r.title,
  }));
}

const markReadStmt = db.prepare(`
  INSERT INTO lesson_reads (lessonId, readAt, fuzzy)
  VALUES (@lessonId, @readAt, @fuzzy)
  ON CONFLICT(lessonId) DO UPDATE SET readAt = @readAt, fuzzy = @fuzzy
`);

/** Upsert a read receipt. `fuzzy` means "didn't stick" — it resurfaces later. */
export function markLessonRead(lessonId: string, fuzzy = false): void {
  markReadStmt.run({
    lessonId,
    readAt: new Date().toISOString(),
    fuzzy: fuzzy ? 1 : 0,
  });
}

const readIdsStmt = db.prepare(`SELECT lessonId FROM lesson_reads`);

export function getReadLessonIds(): string[] {
  return (readIdsStmt.all() as Array<{ lessonId: string }>).map((r) => r.lessonId);
}

const readsStmt = db.prepare(`SELECT lessonId, readAt, fuzzy FROM lesson_reads`);

export interface LessonRead {
  lessonId: string;
  readAt: string;
  fuzzy: boolean;
}

/** Full read receipts — feeds the fuzzy / stale re-read phase. */
export function getLessonReads(): LessonRead[] {
  const rows = readsStmt.all() as Array<{ lessonId: string; readAt: string; fuzzy: number }>;
  return rows.map((r) => ({ lessonId: r.lessonId, readAt: r.readAt, fuzzy: r.fuzzy === 1 }));
}

// TRACK lessons only (seq 0..n). Personalized lessons — mistake:/fix: at
// SEQ_MISTAKE (1000+), walkthrough: at 1100+ — sit outside a topic's track, so
// counting their reads let lessonsRead exceed lessonsTotal (trackSlotCount).
// Both guards on purpose: the seq band is how the planner stores them, the id
// prefix is what they are.
const readCountsStmt = db.prepare(`
  SELECT l.topic AS topic, COUNT(*) AS n
  FROM lesson_reads r
  JOIN lessons l ON l.id = r.lessonId
  WHERE l.seq < 1000
    AND l.id NOT LIKE 'mistake:%'
    AND l.id NOT LIKE 'fix:%'
    AND l.id NOT LIKE 'walkthrough:%'
  GROUP BY l.topic
`);

const readsSinceStmt = db.prepare(`
  SELECT r.lessonId AS lessonId, r.readAt AS readAt, l.title AS title
  FROM lesson_reads r
  LEFT JOIN lessons l ON l.id = r.lessonId
  WHERE r.readAt >= ?
  ORDER BY r.readAt DESC
`);

/**
 * Lessons whose latest read receipt is at or after `sinceIso` (Today's read
 * step: local midnight), newest first. A re-read moves a receipt forward, so
 * re-reading an old lesson counts for today too. Any lesson counts.
 */
export function getReadsSince(sinceIso: string): Array<{ lessonId: string; readAt: string; title: string | null }> {
  return readsSinceStmt.all(sinceIso) as Array<{ lessonId: string; readAt: string; title: string | null }>;
}

/** Per-topic TRACK-lesson read counts (jump index, Reflect). Topics with no reads are absent. */
export function getLessonReadCounts(): Map<Topic, number> {
  const rows = readCountsStmt.all() as Array<{ topic: string; n: number }>;
  const out = new Map<Topic, number>();
  for (const r of rows) out.set(r.topic as Topic, r.n);
  return out;
}

// -----------------------------------------------------------------------------
// Study — personalized-phase source material (grounded in the user's own data).
// -----------------------------------------------------------------------------
const mistakeContextStmt = db.prepare(`
  SELECT a.mistakeTags AS mistakeTags, a.pattern AS pattern, a.problemId AS problemId,
         COALESCE(p.title, '') AS title, COALESCE(p.topic, a.pattern) AS topic
  FROM attempts a
  LEFT JOIN problems p ON p.id = a.problemId
  WHERE a.language = ? AND a.mistakeTags IS NOT NULL
  ORDER BY a.createdAt DESC
`);

export interface MistakeContext {
  tag: string;
  count: number;
  /** The topic the tag showed up in most recently. */
  topic: Topic;
  /** The most recent problem where it bit, for grounding the lesson. */
  problemId: string;
  problemTitle: string;
}

/**
 * Recurring mistake tags with the most recent attempt that carried them, so a
 * mistake lesson can be grounded in a specific problem the user actually missed.
 *
 * Language-scoped on `attempts.language` (not the join) so a deleted problem
 * still contributes its tags: "Python indentation" and "JS hoisting" in one
 * tally would generate a mistake lesson about neither.
 */
export function getMistakeContexts(language: Language): MistakeContext[] {
  const rows = mistakeContextStmt.all(language) as Array<{
    mistakeTags: string;
    pattern: string;
    problemId: string;
    title: string;
    topic: string;
  }>;
  const agg = new Map<string, MistakeContext>();
  for (const row of rows) {
    let tags: unknown;
    try {
      tags = JSON.parse(row.mistakeTags);
    } catch {
      continue;
    }
    if (!Array.isArray(tags)) continue;
    for (const t of tags) {
      if (typeof t !== 'string') continue;
      const cur = agg.get(t);
      if (!cur) {
        // Rows arrive newest-first, so the first sighting is the most recent one.
        agg.set(t, {
          tag: t,
          count: 1,
          topic: row.topic as Topic,
          problemId: row.problemId,
          problemTitle: row.title,
        });
      } else {
        cur.count += 1;
      }
    }
  }
  return [...agg.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

const walkthroughStmt = db.prepare(`
  SELECT a.problemId AS problemId, p.title AS title, p.topic AS topic,
         MAX(a.hintsUsed) AS hintsUsed, MAX(a.solved) AS solved, MAX(a.createdAt) AS lastAt
  FROM attempts a
  JOIN problems p ON p.id = a.problemId
  WHERE p.language = ? AND (a.hintsUsed > 0 OR a.solved = 0)
  GROUP BY a.problemId
  ORDER BY lastAt DESC
  LIMIT ?
`);

export interface WalkthroughCandidate {
  problemId: string;
  title: string;
  topic: Topic;
  hintsUsed: number;
  solved: boolean;
}

/** Problems the user leaned on hints for (or missed) — walkthrough material. */
export function getWalkthroughCandidates(
  language: Language,
  limit = 20
): WalkthroughCandidate[] {
  const rows = walkthroughStmt.all(language, limit) as Array<{
    problemId: string;
    title: string;
    topic: string;
    hintsUsed: number;
    solved: number;
  }>;
  return rows.map((r) => ({
    problemId: r.problemId,
    title: r.title,
    topic: r.topic as Topic,
    hintsUsed: r.hintsUsed,
    solved: r.solved === 1,
  }));
}

// -----------------------------------------------------------------------------
// Reflect — the progress dashboard's reads. Three shapes the existing accessors
// don't cover: per-problem attempt series (trend), per-day counts (heatmap) and
// raw tagged attempts (recent-vs-earlier mistake split). All of the arithmetic
// on top of these lives in the pure ./reflect.compute.js.
// -----------------------------------------------------------------------------
function asTopic(v: string | null): Topic {
  return (TOPICS as readonly string[]).includes(v ?? '') ? (v as Topic) : FOUNDATIONAL_START;
}

const attemptsByProblemStmt = db.prepare(`
  SELECT
    a.problemId   AS problemId,
    a.solved      AS solved,
    a.testsPassed AS testsPassed,
    a.testsTotal  AS testsTotal,
    a.createdAt   AS createdAt,
    COALESCE(p.title, '(deleted problem)') AS title,
    COALESCE(p.topic, a.pattern)           AS topic
  FROM attempts a
  LEFT JOIN problems p ON p.id = a.problemId
  WHERE a.language = ?
  ORDER BY a.createdAt ASC
`);

export interface ProblemAttemptSeries {
  problemId: string;
  title: string;
  topic: Topic;
  /** Chronological, oldest first. */
  attempts: Array<{
    solved: boolean;
    testsPassed: number;
    testsTotal: number;
    createdAt: string;
  }>;
}

/**
 * Every attempt grouped by problem, each group chronological, groups ordered by
 * their first attempt. Feeds the trend metrics (first-submit accuracy, submits
 * to pass, minutes to solve) — all of which need the WHOLE series per problem,
 * which the flat getHistory() list can't express.
 */
export function getAttemptsByProblem(language: Language): ProblemAttemptSeries[] {
  const rows = attemptsByProblemStmt.all(language) as Array<{
    problemId: string;
    solved: number;
    testsPassed: number;
    testsTotal: number;
    createdAt: string;
    title: string;
    topic: string | null;
  }>;

  // Insertion order is first-attempt order because the query is sorted by time.
  const out = new Map<string, ProblemAttemptSeries>();
  for (const r of rows) {
    let entry = out.get(r.problemId);
    if (!entry) {
      entry = { problemId: r.problemId, title: r.title, topic: asTopic(r.topic), attempts: [] };
      out.set(r.problemId, entry);
    }
    entry.attempts.push({
      solved: r.solved === 1,
      testsPassed: r.testsPassed,
      testsTotal: r.testsTotal,
      createdAt: r.createdAt,
    });
  }
  return [...out.values()];
}

const dailyActivityStmt = db.prepare(`
  SELECT
    date(createdAt)                             AS date,
    COUNT(*)                                    AS attempts,
    SUM(CASE WHEN solved = 1 THEN 1 ELSE 0 END) AS solved
  FROM attempts
  WHERE language = ? AND createdAt >= ?
  GROUP BY date(createdAt)
  ORDER BY date(createdAt) ASC
`);

export interface DailyActivityRow {
  /** UTC calendar day, `YYYY-MM-DD`. */
  date: string;
  attempts: number;
  solved: number;
}

/**
 * Attempt + solve counts per UTC day over the last `days` days. Days with no
 * activity are simply absent — reflect.compute.buildActivity fills the grid.
 */
export function getDailyActivity(language: Language, days = 84): DailyActivityRow[] {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return dailyActivityStmt.all(language, since) as DailyActivityRow[];
}

const globalDailyActivityStmt = db.prepare(`
  SELECT
    date(createdAt)                             AS date,
    COUNT(*)                                    AS attempts,
    SUM(CASE WHEN solved = 1 THEN 1 ELSE 0 END) AS solved
  FROM attempts
  WHERE createdAt >= ?
  GROUP BY date(createdAt)
  ORDER BY date(createdAt) ASC
`);

/**
 * The same rollup ACROSS every language — the streak's input, and the one
 * deliberate exception to the required-language rule.
 *
 * A streak is a habit metric, not a skill metric. Python yesterday and
 * JavaScript today is two consecutive days of practice; scoping it per language
 * would report two broken streaks for someone who never missed a day, and would
 * punish the exact behaviour (trying a second language) the app is being
 * extended to allow. Everything else on the dashboard stays per-language,
 * because everything else measures skill in a language.
 *
 * It is a separate function rather than a nullable parameter on
 * getDailyActivity precisely so it cannot be reached by forgetting an argument:
 * calling this is a decision somebody typed.
 */
export function getGlobalDailyActivity(days = 84): DailyActivityRow[] {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return globalDailyActivityStmt.all(since) as DailyActivityRow[];
}

const taggedAttemptsStmt = db.prepare(`
  SELECT a.mistakeTags AS mistakeTags, a.createdAt AS createdAt, a.pattern AS pattern,
         a.problemId AS problemId, p.topic AS topic, p.title AS title
  FROM attempts a
  LEFT JOIN problems p ON p.id = a.problemId
  WHERE a.language = ? AND a.mistakeTags IS NOT NULL
  ORDER BY a.createdAt ASC
`);

export interface TaggedAttemptRow {
  mistakeTags: string[];
  createdAt: string;
  /** The attempt's pattern column (the coach's name for it). */
  pattern?: string;
  problemId?: string;
  /** The problem's topic, or the attempt pattern when the problem is gone. */
  topic?: string;
  problemTitle?: string;
}

/**
 * Raw tagged attempts, chronological — the un-aggregated form a plain
 * count-per-tag rollup throws away. The reflect dashboard needs the timeline to
 * split each tag into recent vs earlier halves ("is this shrinking?").
 */
export function getTaggedAttempts(language: Language): TaggedAttemptRow[] {
  const rows = taggedAttemptsStmt.all(language) as Array<{
    mistakeTags: string;
    createdAt: string;
    pattern: string | null;
    problemId: string | null;
    topic: string | null;
    title: string | null;
  }>;
  const out: TaggedAttemptRow[] = [];
  for (const r of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.mistakeTags);
    } catch {
      continue; // corrupt row — skip rather than break the dashboard
    }
    if (!Array.isArray(parsed)) continue;
    const tags = parsed.filter((t): t is string => typeof t === 'string' && t.length > 0);
    if (!tags.length) continue;
    const row: TaggedAttemptRow = { mistakeTags: tags, createdAt: r.createdAt };
    if (r.pattern) row.pattern = r.pattern;
    if (r.problemId) row.problemId = r.problemId;
    const topic = r.topic ?? r.pattern;
    if (topic) row.topic = topic;
    if (r.title) row.problemTitle = r.title;
    out.push(row);
  }
  return out;
}

const distinctSolvedStmt = db.prepare(`
  SELECT COUNT(DISTINCT problemId) AS n FROM attempts WHERE language = ? AND solved = 1
`);

/** Distinct problems solved at least once in this language (the "solved" tile). */
export function getSolvedProblemCount(language: Language): number {
  return (distinctSolvedStmt.get(language) as { n: number }).n;
}

const hintFreeStmt = db.prepare(`
  SELECT
    COUNT(*)                                       AS total,
    SUM(CASE WHEN hintsUsed = 0 THEN 1 ELSE 0 END) AS hintFree
  FROM attempts
  WHERE language = ?
`);

/** Fraction of this language's attempts made with zero hints, 0..1 (0 when none). */
export function getHintFreeRate(language: Language): number {
  const row = hintFreeStmt.get(language) as { total: number; hintFree: number | null };
  if (!row.total) return 0;
  return (row.hintFree ?? 0) / row.total;
}

// -----------------------------------------------------------------------------
// Settings — the server-side key/value store.
// -----------------------------------------------------------------------------
// One row per setting, `value` holding JSON. Both halves of that are load-bearing
// for what comes next: the AI-provider wizard adds `provider`, `model` and
// `apiKeyRef` as ROWS, never as a migration, and JSON means a value that starts
// life as a string can grow a shape without becoming a schema change either.
//
// Reads are deliberately forgiving (a corrupt row reads as absent) because a
// settings table that can hard-fail startup is a settings table that can brick
// the app over a value nobody can edit without SQL.
const getSettingStmt = db.prepare(`SELECT value FROM settings WHERE key = ?`);
const setSettingStmt = db.prepare(`
  INSERT INTO settings (key, value, updatedAt) VALUES (@key, @value, @updatedAt)
  ON CONFLICT(key) DO UPDATE SET value = @value, updatedAt = @updatedAt
`);

/** Read one setting, or null when it is absent or unparseable. */
export function getSetting<T = unknown>(key: string): T | null {
  const row = getSettingStmt.get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    console.warn(`[db] settings row "${key}" is not valid JSON — treating it as unset`);
    return null;
  }
}

/** Upsert one setting. The value is stored as JSON, whatever its shape. */
export function setSetting(key: string, value: unknown): void {
  setSettingStmt.run({
    key,
    value: JSON.stringify(value),
    updatedAt: new Date().toISOString(),
  });
}

// -----------------------------------------------------------------------------
// Pick prefs — difficulty filter, pattern states, reviews on/off (shared/pick-prefs).
// -----------------------------------------------------------------------------
const firstTriesStmt = db.prepare(`
  SELECT p.topic AS topic, p.difficulty AS difficulty, f.solved AS solved, f.hintsUsed AS hintsUsed
  FROM (
    SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.problemId ORDER BY a.createdAt) AS rn
    FROM attempts a WHERE a.language = ?
  ) f
  JOIN problems p ON p.id = f.problemId
  WHERE f.rn = 1
  ORDER BY f.createdAt ASC
`);

interface FirstTryRow {
  topic: string;
  difficulty: string;
  solved: number;
  hintsUsed: number;
}

/** Per topic: different problems tried, and how many passed on their first submit (any hints). */
export function getTopicHistory(language: Language): Map<Topic, TopicHistory> {
  const out = new Map<Topic, TopicHistory>();
  for (const r of firstTriesStmt.all(language) as FirstTryRow[]) {
    const t = r.topic as Topic;
    const h = out.get(t) ?? { tried: 0, firstTryPassed: 0 };
    h.tried += 1;
    if (r.solved === 1) h.firstTryPassed += 1;
    out.set(t, h);
  }
  return out;
}

/**
 * For a Learning pattern: each EASY problem's first submit, oldest first —
 * true = passed with no hints. pick-prefs.readyToGraduate reads the tail.
 */
export function getLearningFirstTries(language: Language, topic: Topic): boolean[] {
  return (firstTriesStmt.all(language) as FirstTryRow[])
    .filter((r) => r.topic === topic && r.difficulty === 'easy')
    .map((r) => r.solved === 1 && r.hintsUsed === 0);
}

/**
 * The player's pick prefs: what they saved over DEFAULT_PICK_PREFS (their own
 * assessment: core + next Grinding, DP and bit Later, Learning empty).
 */
export function getPickPrefs(): PickPrefs {
  return normalizePickPrefs(getSetting<unknown>(PICK_PREFS_KEY), DEFAULT_PICK_PREFS);
}

/** Whether the stored prefs exist (false = still the history seed). */
export function hasSavedPickPrefs(): boolean {
  return getSetting<unknown>(PICK_PREFS_KEY) !== null;
}

export function setPickPrefs(prefs: PickPrefs): void {
  setSetting(PICK_PREFS_KEY, prefs);
}

/**
 * The earliest due review the player's prefs allow: none at all when reviews
 * are off, and never one on a Later pattern or outside the difficulty filter.
 * (A Learning pattern's review is allowed only at easy.)
 */
export function getFilteredDueReview(language: Language, prefs: PickPrefs): DueReview | null {
  if (!prefs.includeReviews) return null;
  for (const r of getDueReviews(language, 200)) {
    if (!topicAllowed(prefs, r.topic)) continue;
    const learning = prefs.patterns[r.topic] === 'learning';
    if (learning ? r.difficulty !== 'easy' : !difficultyAllowed(prefs, r.difficulty)) continue;
    const row = getReviewRow(r.problemId);
    const q = reviewReasonStmt.get(r.problemId) as { reason: string } | undefined;
    return {
      problemId: r.problemId,
      reason: q?.reason === 'hinted' ? 'hinted' : 'failed',
      attempts: row?.attempts ?? 0,
    };
  }
  return null;
}
const reviewReasonStmt = db.prepare(`SELECT reason FROM review_queue WHERE problemId = ?`);

const recentTopicsStmt = db.prepare(`
  SELECT p.topic AS topic, MAX(a.createdAt) AS at
  FROM attempts a JOIN problems p ON p.id = a.problemId
  WHERE a.language = ? AND a.createdAt >= ?
  GROUP BY p.topic
`);

/** Topics with an attempt since `sinceIso` (Just grind avoids yesterday's patterns). */
export function getTopicsSeenSince(language: Language, sinceIso: string): Set<Topic> {
  return new Set((recentTopicsStmt.all(language, sinceIso) as Array<{ topic: string }>).map((r) => r.topic as Topic));
}

const sittingAttemptsStmt = db.prepare(`
  SELECT solved, hintsUsed FROM attempts WHERE problemId = ? AND createdAt >= ? ORDER BY createdAt ASC
`);

/** How a problem went within a sitting: attempted at all, solved, and passed on the first submit with no hints. */
export function getSittingResult(problemId: string, sinceIso: string): { attempted: boolean; solved: boolean; firstTry: boolean } {
  const rows = sittingAttemptsStmt.all(problemId, sinceIso) as Array<{ solved: number; hintsUsed: number }>;
  return {
    attempted: rows.length > 0,
    solved: rows.some((r) => r.solved === 1),
    firstTry: rows.length > 0 && rows[0].solved === 1 && rows[0].hintsUsed === 0,
  };
}

/** The settings key the active language lives under. */
export const ACTIVE_LANGUAGE_KEY = 'language';

/**
 * The language the app generates and serves in right now.
 *
 * Falls back to DEFAULT_LANGUAGE when the row is absent (every install starts
 * that way — nothing writes this row until someone picks a language) and also
 * when it holds a value no build of this app understands, which is what a
 * downgrade after selecting a language looks like. Never throws: this is called
 * on the read path of nearly every route.
 */
export function getActiveLanguage(): Language {
  const stored = getSetting<unknown>(ACTIVE_LANGUAGE_KEY);
  if (stored === null) return DEFAULT_LANGUAGE;
  if (isLanguage(stored)) return stored;
  console.warn(
    `[db] active language setting is ${JSON.stringify(stored)}, which this build does not ` +
      `support — falling back to ${DEFAULT_LANGUAGE}`
  );
  return DEFAULT_LANGUAGE;
}

/**
 * Set the active language. Takes a `Language`, so the compiler has already
 * rejected an unknown value here — validation of untrusted input belongs at the
 * HTTP boundary (routes/settings.ts), which is the only place a string arrives
 * from outside this repo.
 */
export function setActiveLanguage(language: Language): void {
  setSetting(ACTIVE_LANGUAGE_KEY, language);
}

export { db };
export type { Problem };
