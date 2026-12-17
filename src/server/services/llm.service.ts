import { stripExampleSections, stripPatternLeaks, stripTitleLeak } from '../../shared/pattern-leak.js';
import { TAG_INFO } from '../../shared/mistake-tags.js';
import {
  TOPICS,
  MISTAKE_TAGS,
  LESSON_KINDS,
  type ProblemRecord,
  type CoachingBrief,
  type Hint,
  type HintLevel,
  type Topic,
  type Difficulty,
  type TierLevel,
  type TestCase,
  type Example,
  type TestResult,
  type SessionPlan,
  type ChatTurn,
  type Prediction,
  type Primer,
  type Lesson,
  type LessonKind,
  type TrackOutlineItem,
  type MissedItem,
} from '../../shared/types.js';
import { numberLines, resolveAnchor, sliceLines } from '../../shared/code-lines.js';
// Type-only: the fixes this file produces are STORED by coachfix.service, which
// owns their shape. No runtime import — nothing in here touches the stash.
import type { CoachFix } from './coachfix.service.js';
import type { Language } from '../../shared/languages.js';
import {
  CORPUS_LANGUAGE,
  perLanguage,
  profileFor,
  type LanguageProfile,
} from './llm.language.js';
import { renderCarryBlock, type CarryNote } from '../../shared/today.js';
import { structured, text as textCall } from './llm.client.js';
import { isPatternId, patternShape, type PatternId } from '../../shared/pattern-shapes.js';
import {
  LlmToolCallError,
  looksLikeToolCallFraming,
  type CallMeta,
  type LlmMessage,
  type ToolSpec,
} from './llm.types.js';

// ---------------------------------------------------------------------------
// This file writes PROMPTS and unwraps ANSWERS.
// ---------------------------------------------------------------------------
// It does not know what is at the other end of the wire, and it must not learn.
// `llm.client` turns a role into a configured client; `llm.anthropic` is the one
// file that knows a vendor's request shape. Everything below is the app's own
// vocabulary: a system prompt, a tool schema, a token budget, an answer to
// unwrap. llm.structural.test.ts greps this file to keep it that way — the
// failure mode it prevents is a branch per function, which starts life as one
// `if` and ends up meaning something slightly different in each of eleven
// places.
//
// NOTE on thinking: on both model defaults, omitting `thinking` runs ADAPTIVE
// thinking, and `maxTokens` caps thinking + visible text together. Every call
// site in this file therefore states `thinking` explicitly — `'off'` for the
// cheap forced-tool-use calls where reasoning adds nothing and would eat the
// budget, `'adaptive'` for the two teaching calls (`coach`, `askFollowup`).
//
// NOTE on roles: `role` picks the model and the wall-clock budget. `workhorse`
// is the >= 8000-token structured work, `small` the cheap forced-tool calls,
// `tutor` the one conversational call. See llm.types.DEFAULT_TIMEOUT_MS.

// ===========================================================================
// 1. generateProblem
// ===========================================================================
/**
 * Built once per language at module load — never per call.
 *
 * THE PRECOMPUTATION IS THE CACHING. Every caching scheme in play — Anthropic's
 * ephemeral prefix, and llama.cpp's slot cache for whatever runs this next — is
 * a match on the FRONT of the request, so what makes it work is that this text
 * is byte-identical from one call to the next. Assembling it inside
 * `generateProblem` would work today and keep working right up until somebody
 * folded the topic or the difficulty into it, at which point every request is a
 * cache miss and nothing reports it. There is no per-call scope here to read a
 * dynamic value from, so that mistake is not available.
 *
 * No adapter may reformat what it is handed here either — same reason.
 *
 * For `javascript` the assembled string was byte-identical to the constant this
 * replaced, which was the regression argument when the per-language assembly
 * landed: JavaScript generation sent the prompt it had always sent.
 *
 * IT HAS MOVED ONCE SINCE, DELIBERATELY: the examples rule below. Problems came
 * back with their examples written into the markdown statement AND into
 * `examples[]`, and the pane rendered both, so every generated problem printed
 * Example 1 twice. Changing this text costs one cold cache prefix per model, on
 * one deploy, and llm.golden.test.ts's fixture had to be regenerated with
 * `bin/capture-llm-bodies` to match — which is exactly the deliberate
 * regeneration that comment describes, rather than a red test being made green.
 */
export const GENERATE_SYSTEM_BY_LANGUAGE: Record<Language, string> = perLanguage(
  (p: LanguageProfile) =>
    `You are an expert interview coach and problem author. You produce ONE self-contained LeetCode-style coding problem for a candidate practicing interview patterns in ${p.displayName}.

Hard requirements — the problem MUST be auto-gradeable:
- The solution is a single PURE, DETERMINISTIC ${p.displayName} function. No I/O, no randomness, no Date/network, no global state.
${p.signatureRule}
- The exported/tested function name must exactly match the name in starterCode.
- Every test is { name, args, expected } where args is the ARGUMENT LIST (array) spread into the function, and expected is the exact return value (deep-equal compared). Inputs and outputs must be JSON-serializable (numbers, strings, booleans, null, arrays, plain objects).
- Provide 2-3 visible sampleTests and 8-12 hiddenTests. Hidden tests MUST cover edge cases (empty input, single element, duplicates, negatives, boundaries, large-but-deterministic cases) beyond the samples.
${p.referenceRule}
- The prompt is Markdown: a concise problem statement. It must NOT contain an examples section, worked examples, or sample input/output — those go in examples[] and ONLY there, because the app renders the statement and examples[] one after the other and anything in both is printed twice. constraints[] are short bullet strings.
- examples[] are the human-readable illustrations: 2-3 of them, each with the input as it would be written, the returned output, and a short explanation.
- NEVER NAME THE TECHNIQUE. Spotting the pattern is the skill being practised, so the title, statement, examples and constraints must not name or hint at the intended technique or data structure: no "use a two-pointer approach", no "you must implement binary search", no "Hint:", "Approach:" or "How it works" sections, no "(i.e., use a hash map)" asides. Express a required complexity as a plain bound ("O(log n) time", "O(1) extra space") or through the numeric constraints. The pattern tag goes in pattern and nowhere else.
- pattern is the underlying algorithmic pattern tag (e.g. "two-pointer", "sliding-window", "hashing", "binary-search", "dynamic-programming").${
      p.authoringRules.length ? `\n${p.authoringRules.join('\n')}` : ''
    }

Match the requested topic and difficulty. Keep it crisp and fair — the kind of question that actually shows up in interviews. Return your problem by calling the emit_problem tool exactly once.`
);

/**
 * The tool schema varies too — two of its field descriptions name the language.
 * It is precomputed for the same reason the system prompt is: `tools` sits in
 * front of `system` in the request, so it is INSIDE the cached prefix. A tool
 * definition rebuilt per call is as cache-hostile as a system prompt rebuilt
 * per call, and considerably easier to overlook.
 */
export const EMIT_PROBLEM_TOOL_BY_LANGUAGE: Record<Language, ToolSpec> = perLanguage(
  (p: LanguageProfile): ToolSpec => ({
  name: 'emit_problem',
  description: 'Emit one complete, auto-gradeable coding problem.',
  schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short problem title.' },
      prompt: {
        type: 'string',
        // "Full problem statement" was read as "the whole page", examples
        // included, and the UI then rendered those a second time from
        // examples[]. The schema says what belongs here and what does not,
        // because the system prompt saying it once was not enough.
        description:
          'Problem statement in Markdown: what to compute, and the rules. No examples ' +
          'section and no sample input/output — those belong in examples[] only.',
      },
      pattern: { type: 'string', description: 'Underlying algorithmic pattern tag.' },
      examples: {
        type: 'array',
        description: 'Human-readable illustrative examples.',
        items: {
          type: 'object',
          properties: {
            input: { type: 'string' },
            output: { type: 'string' },
            explanation: { type: 'string' },
          },
          required: ['input', 'output'],
        },
      },
      constraints: {
        type: 'array',
        description: 'Short constraint bullet strings.',
        items: { type: 'string' },
      },
      functionName: {
        type: 'string',
        description: 'The exact function name the tests call (must match starterCode).',
      },
      starterCode: {
        type: 'string',
        description: p.starterCodeSchema,
      },
      sampleTests: {
        type: 'array',
        description: '2-3 visible test cases.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            args: { type: 'array', description: 'Argument list spread into the function.' },
            expected: {},
          },
          required: ['name', 'args', 'expected'],
        },
      },
      hiddenTests: {
        type: 'array',
        description: '8-12 hidden edge-case test cases.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            args: { type: 'array' },
            expected: {},
          },
          required: ['name', 'args', 'expected'],
        },
      },
      referenceSolution: {
        type: 'string',
        description: p.referenceSolutionSchema,
      },
    },
    required: [
      'title',
      'prompt',
      'pattern',
      'examples',
      'constraints',
      'functionName',
      'starterCode',
      'sampleTests',
      'hiddenTests',
      'referenceSolution',
    ],
  },
  })
);

function coerceTests(raw: unknown): TestCase[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t, i) => {
      const tt = (t ?? {}) as Record<string, unknown>;
      const args = Array.isArray(tt.args) ? tt.args : [];
      const name = typeof tt.name === 'string' && tt.name.trim() ? tt.name : `test_${i + 1}`;
      return { name, args, expected: tt.expected };
    })
    .filter((t): t is TestCase => Array.isArray(t.args));
}

function coerceExamples(raw: unknown): Example[] {
  if (!Array.isArray(raw)) return [];
  const out: Example[] = [];
  for (const e of raw) {
    const ee = (e ?? {}) as Record<string, unknown>;
    const input = typeof ee.input === 'string' ? ee.input : '';
    const output = typeof ee.output === 'string' ? ee.output : '';
    if (!input && !output) continue;
    out.push({
      input,
      output,
      explanation: typeof ee.explanation === 'string' ? ee.explanation : undefined,
    });
  }
  return out;
}

function coerceStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is string => typeof s === 'string');
}

// ---------------------------------------------------------------------------
// functionName is not data — it becomes SOURCE
// ---------------------------------------------------------------------------
// The model picks this name, and two of the three runners paste it verbatim
// into generated code: the Go harness writes it into shim.go, and the
// JavaScript harness interpolates it into a `new Function` body. (Python is the
// exception — it looks the name up in a dict and never concatenates it.)
//
// This is NOT a sandbox escape and must not be sold as one: that `new Function`
// already evaluates the whole of `userCode`, and every runner executes inside
// the network-less throwaway container bin/run-submission starts. What a bad
// name actually costs is a BAFFLING failure — a model that answers with
// "two sum", `return`, or a name carrying a quote produces a syntax error in
// machinery the player never wrote and cannot see, reported as a compile_error
// against their own solution.
//
// So the check lives HERE, at the one point where the name is accepted, which
// is what makes it apply to every language rather than to whichever runner
// happened to be written most carefully. The Go runner keeps its own identical
// check on purpose: it is the point of interpolation, and the tests JSON it
// reads can be produced by more than this function.
const FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Reserved words, per language, because they are not the same list and a shared
 * union would reject legitimate names.
 *
 * `map`, `range` and `type` are Go keywords and perfectly ordinary JavaScript
 * function names; `pass` and `is` are Python keywords and fine in Go. Rejecting
 * a valid `map(...)` JavaScript problem to save one Set would trade a real,
 * frequent generation failure for a hypothetical one.
 */
const RESERVED_FUNCTION_NAMES: Record<Language, ReadonlySet<string>> = {
  // Reserved words + the future-reserved and strict-mode words, since a `new
  // Function` body is parsed in sloppy mode but the generated solutions are not
  // guaranteed to be.
  javascript: new Set([
    'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
    'finally', 'for', 'function', 'if', 'implements', 'import', 'in',
    'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
    'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
    'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  ]),
  python: new Set([
    'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
    'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
    'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
    'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  ]),
  // The same 25 words test-harness/go/runner.go rejects. Kept in step with it
  // deliberately: two copies of one list is the price of defence in depth.
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
    'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
    'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
    'var',
  ]),
  java: new Set([
    'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
    'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
    'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements',
    'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
    'package', 'private', 'protected', 'public', 'return', 'short', 'static',
    'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws',
    'transient', 'try', 'void', 'volatile', 'while',
  ]),
};

/**
 * The accepted name, or a thrown Error naming the field and saying why.
 *
 * Exported for the tests, and because anything else that ever accepts a
 * model-authored function name should call this rather than write the regex
 * out a third time.
 */
export function validateFunctionName(name: string, language: Language): string {
  if (!FUNCTION_NAME_PATTERN.test(name)) {
    throw new Error(
      `Generated problem has an unusable functionName ${JSON.stringify(name)}: ` +
        'it must be a plain identifier — a letter or underscore followed by ' +
        'letters, digits or underscores.'
    );
  }
  if (RESERVED_FUNCTION_NAMES[language].has(name)) {
    throw new Error(
      `Generated problem has an unusable functionName ${JSON.stringify(name)}: ` +
        `it is a reserved word in ${profileFor(language).displayName}.`
    );
  }
  return name;
}

export interface GeneratedProblem {
  title: string;
  prompt: string;
  pattern: string;
  examples: Example[];
  constraints: string[];
  functionName: string;
  starterCode: string;
  sampleTests: TestCase[];
  hiddenTests: TestCase[];
  referenceSolution: string;
}

/** Options that steer generation toward variations / novelty / no repeats. */
export interface GenerateProblemOpts {
  /** Drill the SAME core technique as this solved problem, in a new scenario. */
  variationOf?: { title: string; pattern: string; prompt?: string };
  /** Titles the new problem must not reuse. */
  avoidTitles?: string[];
  /** Extra freeform steer (e.g. "introduce this pattern gently at easy"). */
  noveltyHint?: string;
  /** A /patterns card ("Practice this"): the problem must be solved with this pattern. */
  pattern?: PatternId;
}

// ---------------------------------------------------------------------------
// Per-difficulty rubric. Appended to the USER message, not the cached system
// prompt, so adding a rung never invalidates the prompt cache.
//
// `expert` is the whole reason the tier exists. Without a rubric the model
// writes a hard problem with a bigger `n` and calls it expert, which would make
// the top of the ladder a lie. The three demands below — composition, a
// non-obvious reduction, and constraints that actually force the complexity —
// are what separate it from `hard`, and the hidden tests are asked to be
// adversarial rather than merely thorough.
//
// `hard` needs a rubric for the mirror-image reason: unbriefed, the model
// reaches for composition here too, and a first hard-tier problem that demands
// two unfamiliar techniques at once (binary-search-on-the-answer AND an O(n)
// counting trick) teaches neither. Hard is ONE hard idea, carefully
// implemented; composition is what `expert` is for.
//
// ONE BULLET IN `expert` IS PER-LANGUAGE, and it is the only one that could not
// simply have the language's name swapped into it. The original read "integer
// edges that stay inside JS safe-integer range", which conflates a TRANSPORT
// constraint with a LANGUAGE one: the ±(2^53-1) bound holds for all three
// languages because every `expected` is stored and compared after a round-trip
// through Node's JSON.parse, and it holds even where the language could
// represent more. What differs is why a model would breach it and what breaks
// when it does — silent precision loss in JS, arbitrary-precision ints in
// Python, a 64-bit `int` in Go, 32-bit wraparound in Java. See
// LanguageProfile.integerRubric.
// ---------------------------------------------------------------------------
export const DIFFICULTY_BRIEF_BY_LANGUAGE: Record<Language, Partial<Record<Difficulty, string>>> =
  perLanguage((p: LanguageProfile) => ({
  hard: `This is a HARD problem — one rung below expert. Hard means ONE hard idea, implemented carefully. Every one of these must hold:

- EXACTLY ONE HARD IDEA: the intended solution turns on a single non-obvious insight — one reduction, one invariant, one data structure used in a way the candidate hasn't had to reach for before. The difficulty comes from seeing that idea and implementing it correctly, not from how many ideas are stacked.
- DO NOT COMPOSE TWO UNFAMILIAR TECHNIQUES: composition is what makes a problem EXPERT, and it is the wrong shape here. Never require the candidate to discover two techniques they have not met before and make them cooperate — e.g. binary-search-over-the-answer wrapped around an O(n) two-pointer counting trick is two hard ideas at once, and at this rung it is brutal rather than instructive. If the intended solution needs a second technique, that second technique must be a routine one they already own (a sort, a hash map, a prefix sum), used in the ordinary way.
- CAREFUL IMPLEMENTATION IS PART OF THE DIFFICULTY: bounds, tie-breaks, the update order inside the loop, the degenerate cases. A correct idea implemented sloppily should fail the hidden tests.
- CONSTRAINTS THAT RULE OUT BRUTE FORCE: put concrete numeric bounds in constraints[] chosen so the naive approach is definitively too slow and the intended complexity survives.
- DEPTH, NOT BULK: one idea plus careful implementation. Never several easy sub-tasks stapled together, never a multi-part "also return X" chore. The statement stays short; the thinking is what is long.

hiddenTests must probe the implementation of that one idea: the exact boundary where an off-by-one flips the answer, ties and duplicates, and the degenerate cases (empty, single element, all-identical, sorted, reverse-sorted). referenceSolution must be the intended solution, not a brute force.`,

  expert: `This is an EXPERT problem — the top rung of the ladder. A hard problem with bigger inputs is NOT expert. Every one of these must hold:

- COMPOSITION: the intended solution must combine AT LEAST TWO distinct techniques that have to cooperate — e.g. binary search on the answer wrapped around a greedy feasibility check; a monotonic stack whose output feeds a prefix-sum sweep; hashing to canonicalize plus a two-pointer invariant to scan; sorting by one key while maintaining a heap on another. One textbook pattern applied cleanly is a MEDIUM problem. Do not write that.
- A NON-OBVIOUS REDUCTION: the first idea a strong candidate reaches for should be the WRONG one. The intended approach should turn on a reframing — an invariant, counting complements instead of matches, processing in an unexpected order, transforming to differences/prefix space, or solving the dual. The prompt must make the reduction discoverable but must never state it.
- CONSTRAINTS THAT FORCE THE OPTIMAL COMPLEXITY: put concrete numeric bounds in constraints[] (e.g. "1 <= n <= 2*10^5", "|values| <= 10^9") chosen so the obvious brute force is definitively too slow and only the intended complexity survives. The bounds are a filter, not decoration — pick them deliberately.
- DEPTH, NOT BULK: exactly one hard idea plus careful implementation. Never several easy sub-tasks stapled together, never a multi-part "also return X" chore. The statement stays short; the thinking is what is long.

hiddenTests must be ADVERSARIAL — aimed at the plausible-but-wrong solutions, not just at coverage. Include, at minimum:
- a case where the natural greedy/one-pass answer is wrong but looks right on the examples
- ties and duplicates where an unstable comparator or a >= vs > choice flips the result
- the exact boundary where an off-by-one in the reduction changes the answer
- degenerate structure: empty, single element, all-identical, strictly increasing, strictly decreasing, all-negative
${p.integerRubric}
- one larger structured case of AT MOST ~200 elements, written out explicitly in args (it must stay JSON-serializable), built from a rule that punishes an accidental O(n^2) or a wrong tie-break. Keep it to 200: the whole problem is emitted as literal JSON in a single tool call, and a few thousand elements would truncate the response and throw the problem away. Punish wrong solutions structurally, not by sheer size

referenceSolution must be the INTENDED optimal solution, not a brute force, and the whole hidden suite must run comfortably inside a few seconds.`,
  }));

export function buildGenerateUserMessage(
  language: Language,
  topic: Topic,
  difficulty: Difficulty,
  opts?: GenerateProblemOpts
): string {
  let msg = `Create one ${difficulty} problem for the topic/pattern "${topic}". Make it self-contained and deterministic so it can be auto-graded.`;
  const brief = DIFFICULTY_BRIEF_BY_LANGUAGE[language][difficulty];
  if (brief) msg += `\n\n${brief}`;
  // Only a validated PatternId gets here, and only its card's fixed title goes
  // into the prompt, never text from the request.
  if (opts?.pattern && isPatternId(opts.pattern)) {
    const name = patternShape(opts.pattern).title.toLowerCase();
    msg += `\n\nThe intended solution MUST use the ${name} pattern: pick a problem where ${name} is the natural optimal approach and the referenceSolution uses it. Still do not name the technique in the title or statement.`;
  }
  if (opts?.variationOf) {
    msg += `\n\nThis should be a VARIATION that drills the SAME core technique as the problem titled "${opts.variationOf.title}" (pattern: ${opts.variationOf.pattern}) — but in a genuinely new scenario/shape (different framing, inputs, or domain), NOT a reworded copy.`;
    if (opts.variationOf.prompt) {
      msg += `\nFor reference, that problem's statement was:\n"""\n${opts.variationOf.prompt}\n"""\nDo NOT reuse its story or structure — only the underlying technique.`;
    }
  }
  if (opts?.avoidTitles && opts.avoidTitles.length) {
    msg += `\n\nDo NOT reuse any of these existing titles (pick a clearly different title and scenario): ${opts.avoidTitles
      .map((t) => `"${t}"`)
      .join(', ')}.`;
  }
  if (opts?.noveltyHint) {
    msg += `\n\n${opts.noveltyHint}`;
  }
  return msg;
}

/**
 * `language` leads and is required, matching the db accessors: a defaulted
 * language would turn every missed call site into a silent JavaScript
 * generation that looks perfectly correct until the problem is graded by the
 * wrong harness. Required means a missed site is a compile error.
 */
export async function generateProblem(
  language: Language,
  topic: Topic,
  difficulty: Difficulty,
  opts?: GenerateProblemOpts
): Promise<GeneratedProblem> {
  const profile = profileFor(language);

  // Truncation is the single most likely generation failure, and without this
  // check it surfaces as a confusing downstream "missing tests" error. Name it
  // so the retry in bank.service logs the real cause.
  //
  // It is checked on BOTH exits because a cut-off tool call has two shapes: a
  // partial one that comes back and fails to parse, and none at all. The second
  // used to be indistinguishable from "the model ignored the tool".
  //
  // The output-token count is included because it is the number that tells the
  // two causes apart, and it cost a raw-response dump to learn that: a budget
  // that was genuinely too small stops SHORT of it on the next attempt, while a
  // completion that degenerated into repetition lands on it exactly, every time.
  // The cause is chained so the client's own message — which knows about
  // ceilings and how to raise them — survives to anyone who looks.
  const truncated = (meta?: CallMeta, cause?: unknown) => {
    const err = new Error(
      `Generation truncated at max_tokens (${difficulty}/${topic})` +
        (meta ? ` after ${meta.usage.outputTokens} output tokens` : '') +
        ` — the emitted problem was cut off mid-tool-call.`
    );
    // Assigned rather than passed to the constructor: the ErrorOptions overload
    // needs lib ES2022, and raising the lib for one field is a bigger change
    // than this line.
    if (cause !== undefined) (err as Error & { cause?: unknown }).cause = cause;
    return err;
  };

  let input: Record<string, unknown>;
  try {
    const call = await structured({
      role: 'workhorse',
      // A problem carries its whole hidden test suite as literal JSON, so the
      // output is far larger than any other call here. At 8000 a big adversarial
      // suite gets cut off mid-array and lands as "missing hidden tests".
      maxTokens: 16000,
      // Off deliberately: the whole output is one forced tool call of literal
      // JSON, and thinking here would compete with the test suite for the same
      // 16000 tokens — the exact truncation this budget exists to avoid.
      thinking: 'off',
      system: GENERATE_SYSTEM_BY_LANGUAGE[language],
      tool: EMIT_PROBLEM_TOOL_BY_LANGUAGE[language],
      messages: [
      {
      role: 'user',
      content: buildGenerateUserMessage(language, topic, difficulty, opts),
      },
      ],
    });
    if (call.meta.stop === 'max_tokens') throw truncated(call.meta);
    input = call.input;
  } catch (err) {
    if (err instanceof LlmToolCallError && err.meta.stop === 'max_tokens') {
      throw truncated(err.meta, err);
    }
    throw err;
  }

  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'Untitled Problem';
  // `solve` when the model omitted the field entirely — an omission is a shape
  // the fallback can honestly cover. A name that is PRESENT and unusable is
  // not: silently renaming it to `solve` would leave starterCode, the reference
  // solution and the prompt all calling something that no longer exists.
  const functionName = validateFunctionName(
    typeof input.functionName === 'string' && input.functionName.trim()
      ? input.functionName.trim()
      : 'solve',
    language
  );
  const starterCode =
    typeof input.starterCode === 'string' && input.starterCode.trim()
      ? input.starterCode
      : profile.starterStub(functionName);
  const referenceSolution =
    typeof input.referenceSolution === 'string' ? input.referenceSolution : '';

  const sampleTests = coerceTests(input.sampleTests);
  const hiddenTests = coerceTests(input.hiddenTests);

  if (sampleTests.length === 0 || hiddenTests.length === 0) {
    throw new Error('Generated problem is missing sample or hidden tests.');
  }
  if (!referenceSolution.trim()) {
    throw new Error('Generated problem is missing a reference solution.');
  }

  // The deterministic backstop for the NEVER NAME THE TECHNIQUE rule above
  // (shared/pattern-leak.ts): the prompt rule alone was ignored on 44 of 73
  // banked problems. Strips only directive text, never a bare mention.
  const examples = coerceExamples(input.examples).map((e) =>
    e.explanation ? { ...e, explanation: stripPatternLeaks(e.explanation) } : e
  );
  const statement = stripPatternLeaks(typeof input.prompt === 'string' ? input.prompt : '');
  return {
    title: stripTitleLeak(title),
    // The statement's own worked examples go when examples[] has them: the UI
    // renders examples[] right under it, and both is the same thing twice.
    prompt: examples.length ? stripExampleSections(statement) : statement,
    pattern: typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern.trim() : topic,
    examples,
    constraints: coerceStrings(input.constraints).map(stripPatternLeaks).filter((c) => c.trim()),
    functionName,
    starterCode,
    sampleTests,
    hiddenTests,
    referenceSolution,
  };
}

// ===========================================================================
// 2. coach
// ===========================================================================
/** One `  - tag — hint` line per vocabulary entry, for the coaching prompt. */
const MISTAKE_TAG_LINES = MISTAKE_TAGS.map((t) => `  - ${t} — ${TAG_INFO[t].hint}`).join('\n');

/** Per language, and precomputed — same cached-prefix argument as generation. */
export const COACH_SYSTEM_BY_LANGUAGE: Record<Language, string> = perLanguage(
  (p: LanguageProfile) =>
    `You are a direct, encouraging technical interview coach. A candidate just submitted a ${p.displayName} solution which was run against real hidden tests. You are given the problem, the reference solution, the candidate's code, and the ACTUAL per-test results.

Your job: a structured coaching brief focused on INTERVIEW PATTERN MASTERY.
- approach: paraphrase what the candidate's code actually does, in plain language. Be accurate about their real approach.
- missed: concrete things they got wrong or overlooked, as an array of OBJECTS. TIE each item to the specific failing test(s) and the root cause. If everything passed, note remaining risks or edge cases they handled implicitly. Empty array only if truly flawless. Each object has:
  - note (REQUIRED): the bullet itself — exactly the sentence or two you would have written anyway.
  - quote: the line, or at most a few CONSECUTIVE lines, of THEIR submission that this item is about, copied CHARACTER FOR CHARACTER out of the CANDIDATE'S SUBMISSION block. It is used to find that line in their editor and light it up, so it must be a line they actually wrote — never a line you wish they had written, never a paraphrase, never your own corrected version. Use null when the item is about something ABSENT from their code (a missing guard, an unhandled empty case, a check they never made): there is no line to point at, and an invented one points at the wrong place.
  - line: the gutter number of the first quoted line. It is used ONLY to disambiguate when the quoted text appears more than once, so give it whenever you give a quote, and null when quote is null.
  - fix: what those exact quoted lines SHOULD have been — the replacement for them and nothing else, same indentation, no surrounding code, no commentary. Only when you gave a quote, and only when replacing those few lines genuinely fixes the item. Use null when quote is null, or when the fix is "rewrite the approach".
- pattern: name the underlying pattern this problem tests.
- patternRecognition: how to RECOGNIZE this pattern in a future problem — the signals/cues an interviewer plants. This is the most valuable part.
- complexity: the candidate's time & space complexity ("yours") vs the optimal ("optimal"), each as a short string like "O(n^2) time, O(1) space".
- improvement: one short, direct nudge on how to get better at this pattern.
- mistakeTags: choose ZERO OR MORE tags describing the recurring failure modes this submission shows, chosen ONLY from this fixed vocabulary (tag — what it means):
${MISTAKE_TAG_LINES}
  Prefer the MOST SPECIFIC tag that fits: a binary-search lo/hi mistake is search-boundary, not off-by-one; a grid indexed before its bounds check is bounds-guard-order, not runtime-error. Use edge-case-missed only when no specific tag fits. Return an EMPTY array if the solution was clean. Do NOT invent tags outside this list.
- calibration: ONLY when the candidate provided a pre-solve prediction (given below). Write one short sentence comparing their PREDICTED approach/time/space against what their code ACTUALLY does — name the gap plainly (e.g. "You predicted O(n) but your nested scan is O(n^2)"). If they were right, affirm it briefly. If no prediction was provided, return an empty string.

The CANDIDATE'S SUBMISSION is shown to you with a "   7 | " line-number gutter that the app added — it is NOT part of their code. Never copy the gutter into a quote or a fix; quote the code that follows it.

Be specific and honest. Reference the real test names and outcomes. Call emit_coaching exactly once.`
);

/**
 * The coaching schema, and the one tool in this app that asks to be validated
 * EXACTLY.
 *
 * WHY `exactSchema` IS SET HERE AND NOWHERE ELSE. This is the only tool whose
 * schema is not a flat bag of strings — `missed` is an array of objects and
 * `complexity` is an object — and that nesting is exactly where a real model
 * stopped emitting JSON. Measured on five live calls against one real broken
 * submission: with `missed` as an array of OBJECTS the call came back structurally
 * broken 4 times out of 4 (once as `stop_reason: end_turn` with the last five
 * fields simply absent, once with the `missed` subfields flattened to the top
 * level, twice with the remainder of the call serialized into a string); with
 * `missed` as a plain `string[]` — the fifth call, same prompt, same submission —
 * it came back clean. Peak output was 2101 tokens against a 16000 budget and 0
 * thinking tokens, so it was neither truncation nor budget: it was the shape.
 *
 * (The comment that used to sit here called `strict: true` "an OpenAI-only
 * spelling the adapter deliberately avoids". That was wrong. Anthropic's strict
 * tool use is GA, takes no beta header, and lives as a top-level field on the
 * TOOL — not on `tool_choice` — where it guarantees `tool_use.input` validates
 * against this schema. The similarly-named field that the local-endpoint
 * adapter deliberately does not send is a different question, and it is why
 * `exactSchema` is intent rather than a vendor flag: see ToolSpec.)
 *
 * WHAT STRICT COSTS, AND HOW THE OPTIONAL FIELDS SURVIVE IT. Strict requires
 * `additionalProperties: false` and requires every property to be named in
 * `required` — which reads like the opposite of what this schema wants, since
 * `quote`, `line` and `fix` must stay omittable: a fabricated `quote` (a
 * "missing guard" line that does not exist in the submission) is the single
 * most expensive thing the coach can invent. They stay omittable IN EFFECT by
 * being typed nullable. The model writes `null` where it would have written
 * nothing, `coerceMissed` treats an explicit null exactly as it treats an
 * absent field, and the instruction in COACH_SYSTEM_BY_LANGUAGE still says
 * "omit" because that is the behaviour being asked for.
 */
const MISSED_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    note: { type: 'string', description: 'The bullet: what they got wrong or overlooked.' },
    quote: {
      // Nullable rather than absent — see the note above. `null` IS the omission.
      type: ['string', 'null'],
      description:
        "The line(s) of THEIR submission this is about, copied verbatim without the line-number gutter. Use null when the item is about code that is ABSENT.",
    },
    line: {
      type: ['number', 'null'],
      description: 'Gutter line number of the first quoted line (disambiguation only); null with no quote.',
    },
    fix: {
      type: ['string', 'null'],
      description:
        'What those exact quoted lines should have been — the replacement and nothing else. Only alongside a quote; null otherwise.',
    },
  },
  required: ['note', 'quote', 'line', 'fix'],
  additionalProperties: false,
} as const;

/** Everything except `missed`, which is the only field the two variants differ in. */
const COACHING_PROPERTIES_BUT_MISSED = {
  approach: { type: 'string' },
  pattern: { type: 'string' },
  patternRecognition: { type: 'string' },
  complexity: {
    type: 'object',
    properties: {
      yours: { type: 'string' },
      optimal: { type: 'string' },
    },
    required: ['yours', 'optimal'],
    additionalProperties: false,
  },
  improvement: { type: 'string' },
  mistakeTags: {
    type: 'array',
    description: `Recurring failure-mode tags, chosen ONLY from: ${MISTAKE_TAGS.join(', ')}. Empty if clean.`,
    items: { type: 'string', enum: MISTAKE_TAGS as unknown as string[] },
  },
  calibration: {
    type: 'string',
    description:
      'Predicted-vs-actual complexity/approach note when a prediction was provided; empty string otherwise.',
  },
} as const;

/**
 * Every property, in the order they are described in the system prompt.
 *
 * Built ONCE at module load, like every other tool here — see the byte-stability
 * note in llm.types.ts. A schema rebuilt per call is a cached prefix thrown away
 * per call.
 */
const coachingSchema = (missed: Record<string, unknown>) => ({
  type: 'object' as const,
  properties: {
    approach: COACHING_PROPERTIES_BUT_MISSED.approach,
    missed,
    pattern: COACHING_PROPERTIES_BUT_MISSED.pattern,
    patternRecognition: COACHING_PROPERTIES_BUT_MISSED.patternRecognition,
    complexity: COACHING_PROPERTIES_BUT_MISSED.complexity,
    improvement: COACHING_PROPERTIES_BUT_MISSED.improvement,
    mistakeTags: COACHING_PROPERTIES_BUT_MISSED.mistakeTags,
    calibration: COACHING_PROPERTIES_BUT_MISSED.calibration,
  },
  // Strict wants all of them. `mistakeTags` and `calibration` were already
  // documented in the prompt as "empty array"/"empty string" rather than
  // "omit", so requiring them asks for nothing new.
  required: [
    'approach',
    'missed',
    'pattern',
    'patternRecognition',
    'complexity',
    'improvement',
    'mistakeTags',
    'calibration',
  ],
  additionalProperties: false,
});

const EMIT_COACHING_TOOL: ToolSpec = {
  name: 'emit_coaching',
  description: 'Emit the structured coaching brief.',
  exactSchema: true,
  // Last in the schema, empty by design whenever there is no prediction, and
  // — measured, twice, live — where this model parks its closing tool-call
  // markup once the brief is written. See ToolSpec.leakSink.
  leakSink: 'calibration',
  schema: coachingSchema({
    type: 'array',
    items: MISSED_ITEM_SCHEMA as unknown as Record<string, unknown>,
  }),
};

/**
 * The same brief with the ANCHORS GIVEN UP: `missed` is a plain array of
 * strings again.
 *
 * THIS IS THE FALLBACK, AND IT IS A REAL ANSWER RATHER THAN AN ERROR. The
 * validation added alongside it is honest but merciless: a model that cannot
 * produce the nested shape now fails the coaching call outright, and for a
 * local-model install that would turn a brief that reads a little plainer into
 * "coaching is temporarily unavailable" on every single submit — strictly worse
 * than what shipped before any of this. So a structural failure buys exactly
 * ONE retry, with this schema, which is the schema that was measured clean.
 *
 * What the player loses is the click-to-highlight anchor and the suggested
 * replacement. What they keep is every bullet, tied to the failing tests, which
 * is what "what you missed" was for two weeks ago and is still worth reading.
 * `coerceMissed`'s string branch — written for exactly this — renders it.
 */
const EMIT_COACHING_TOOL_PLAIN_MISSED: ToolSpec = {
  name: 'emit_coaching',
  description: 'Emit the structured coaching brief.',
  exactSchema: true,
  // Last in the schema, empty by design whenever there is no prediction, and
  // — measured, twice, live — where this model parks its closing tool-call
  // markup once the brief is written. See ToolSpec.leakSink.
  leakSink: 'calibration',
  schema: coachingSchema({
    type: 'array',
    items: { type: 'string' },
    description:
      'Concrete things they got wrong or overlooked, one sentence or two per item, each tied to the failing test(s) and the root cause.',
  }),
};

/** Keep only tags in the fixed vocabulary (defensive — the schema also constrains). */
const MISTAKE_TAG_SET = new Set<string>(MISTAKE_TAGS as readonly string[]);
function coerceMistakeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t === 'string' && MISTAKE_TAG_SET.has(t) && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * At most eight bullets survive.
 *
 * Not a token guard — the model already wrote them by the time we are here. It
 * is a reading guard: "what you missed" is a list somebody acts on, and a
 * twenty-item list is a list nobody acts on. Eight is roughly one screen.
 */
const MAX_MISSED_ITEMS = 8;

/** What `coach()` hands back alongside the brief, keyed by index into `missed`. */
export interface CoachResult {
  brief: CoachingBrief;
  /**
   * Corrected code, keyed by its index in `brief.missed`. A SIDECAR, not a
   * field on the brief — the caller stashes these and puts back only opaque
   * ids. A field would have to be stripped before serialization, and stripping
   * is one forgotten code path away from shipping the answer to devtools.
   */
  fixes: Map<number, CoachFix>;
}

/**
 * Turn whatever came back in `missed` into MissedItems, resolving anchors
 * against the source the candidate actually submitted.
 *
 * THE STRING BRANCH IS THE MOST IMPORTANT PART OF THIS FUNCTION. A schema is a
 * request, not a guarantee: a small local model — which this app is explicitly
 * built to run on — will answer `["you never reset left", "…"]` no matter what
 * the items say, because a flat array of strings is what "missed" looks like in
 * its training data. Without the branch, every one of those items fails the
 * object check and the whole section renders EMPTY. With it, the worst case is
 * a brief that reads exactly as it did before this feature existed: complete,
 * just not clickable. That is the entire degradation story.
 *
 * The other rules, each earning its line:
 *  - a blank `note` drops the item; there is nothing to render and a bullet
 *    consisting of an anchor is not a sentence;
 *  - `fix` is dropped when the anchor did not resolve — a correction with no
 *    "before" to sit against is not a diff, it is a code sample;
 *  - `fix` is dropped when it equals the line it replaces, which is what a
 *    model emits when it has run out of things to say and is filling a field.
 */
function coerceMissed(
  raw: unknown,
  source: string
): { missed: MissedItem[]; fixes: Map<number, CoachFix> } {
  const missed: MissedItem[] = [];
  const fixes = new Map<number, CoachFix>();
  if (!Array.isArray(raw)) return { missed, fixes };

  // Counted for the warn below, which is the ONLY visibility anyone has into
  // quote fidelity. Everything about this feature rests on the model quoting
  // its way back to a real line, and that assumption fails SILENTLY — an
  // unresolved anchor renders as ordinary prose, indistinguishable from a
  // bullet the coach never tried to anchor.
  let quoted = 0;
  let unresolved = 0;

  for (const entry of raw) {
    if (missed.length >= MAX_MISSED_ITEMS) break;

    if (typeof entry === 'string') {
      const note = entry.trim();
      if (note) missed.push({ note });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    const e = entry as Record<string, unknown>;
    const note = typeof e.note === 'string' ? e.note.trim() : '';
    if (!note) continue;

    const item: MissedItem = { note };
    const quote = typeof e.quote === 'string' ? e.quote : '';
    if (quote.trim()) {
      quoted++;
      // A grammar-constrained decoder emits `"line": "7"` often enough to be
      // worth two lines here; a hint that fails to parse is simply absent, and
      // absent is a case resolveAnchor already handles.
      //
      // `null` IS ABSENT, and it has to be spelled out: `Number(null)` is 0,
      // which is finite, so without this line a schema that (for strict tool
      // use) declares `line` required-but-nullable would hand resolveAnchor a
      // confident hint of line 0 for every item the coach declined to anchor.
      const hintRaw = e.line == null ? NaN : typeof e.line === 'number' ? e.line : Number(e.line);
      const hint = Number.isFinite(hintRaw) ? hintRaw : undefined;
      const anchor = resolveAnchor(source, quote, hint);
      if (anchor) item.anchor = anchor;
      else unresolved++;
    }

    const index = missed.length;
    missed.push(item);

    const fix = typeof e.fix === 'string' ? e.fix.replace(/\s+$/, '') : '';
    if (item.anchor && fix.trim()) {
      const before = sliceLines(source, item.anchor);
      if (fix.trim() !== before.trim()) fixes.set(index, { before, after: fix });
    }
  }

  if (unresolved > 0) {
    // Deliberately a warn on every occurrence rather than a sampled metric:
    // this app has one user and one log. If most quotes stop resolving, the
    // first lever is a worked example in the prompt above — but only this line
    // makes "most quotes stop resolving" an observable event at all.
    console.warn(`[coach] anchor unresolved (${unresolved}/${quoted})`);
  }
  return { missed, fixes };
}

function summarizeResults(results: TestResult[]): string {
  return results
    .map((r) => {
      const status = r.passed ? 'PASS' : 'FAIL';
      const parts = [`- [${status}] ${r.name} (${r.timeMs}ms)`];
      if (!r.passed) {
        if (r.expected !== undefined) parts.push(`    expected: ${r.expected}`);
        if (r.actual !== undefined) parts.push(`    actual:   ${r.actual}`);
        if (r.stderr) parts.push(`    error:    ${r.stderr}`);
      }
      return parts.join('\n');
    })
    .join('\n');
}

export async function coach(
  problem: ProblemRecord,
  userCode: string,
  results: TestResult[],
  prediction?: Prediction,
  /**
   * Today's step notes (Phase F carry-forward). Appended to the USER message,
   * never the system prompt, so the cached system prefix holds; with none the
   * body is byte-identical to before (the golden `coach` entry).
   */
  carry?: readonly CarryNote[]
): Promise<CoachResult> {
  const passed = results.filter((r) => r.passed).length;
  // Off the PROBLEM, never off the active setting — the problem is what the
  // reference solution and every `expected` were written in.
  const fence = profileFor(problem.language).promptFence;

  const predictionBlock = prediction
    ? `\n\nCANDIDATE'S PRE-SOLVE PREDICTION (compare against their actual code for the calibration field):
- intended approach: ${prediction.approach || '(none given)'}
- predicted time: ${prediction.predTime || '(none)'}
- predicted space: ${prediction.predSpace || '(none)'}
- confidence: ${prediction.confidence}/5`
    : '';

  // The candidate's code is NUMBERED here and the reference solution is not.
  //
  // Numbering costs nothing that was not already being paid. Only the system
  // block is marked for prompt caching; this user message carries the
  // candidate's code and their test results, so it is unique on every submit
  // and was never a cache hit to begin with. A gutter therefore buys a
  // reliable tiebreaker for duplicate lines (`left++`, a bare `}`) for ~5
  // tokens a line and nothing else. It is on the candidate's block ONLY
  // because that is the only buffer an anchor can point into — numbering the
  // reference too would invite a quote out of the wrong one, which would
  // resolve to nothing and cost a bullet its anchor.
  const userMessage = `PROBLEM: ${problem.title} (pattern: ${problem.pattern}, difficulty: ${problem.difficulty})

Statement:
${problem.prompt}

Function under test: ${problem.functionName}

REFERENCE SOLUTION:
\`\`\`${fence}
${problem.referenceSolution}
\`\`\`

CANDIDATE'S SUBMISSION:
\`\`\`${fence}
${numberLines(userCode)}
\`\`\`

TEST RESULTS (${passed}/${results.length} passed):
${summarizeResults(results)}${predictionBlock}${renderCarryBlock(carry ?? [])}`;

  /**
   * One attempt, with the truncation check that has to happen while the stop
   * reason is still visible.
   */
  const ask = async (tool: ToolSpec, onSmall = false): Promise<Record<string, unknown>> => {
    const truncated = (meta: CallMeta) =>
      new Error(
        `Coaching truncated at max_tokens (${problem.title}) after ` +
          `${meta.usage.outputTokens} output tokens — the brief would have ` +
          `rendered with empty fields rather than absent ones.`,
      );
    let call: Awaited<ReturnType<typeof structured>>;
    try {
      call = await structured({
        // Teaching call, but it fires on EVERY submit — so it stays on the
        // workhorse role and pays for thinking rather than for the bigger model.
        // (askFollowup fires only when the candidate actually asks, which is why
        // that one is the `tutor` role.) If coaching quality disappoints, switching
        // this to `tutor` is the whole change.
        //
        // `small` only on the one structural retry below, which also gets the
        // workhorse's wall-clock budget: the small role's 60s default was sized
        // for thinking-off calls, not for a 16000-token adaptive brief.
        ...(onSmall
          ? { role: 'small' as const, timeoutMs: 180_000 }
          : { role: 'workhorse' as const }),
        // 2500 was sized for a thinking-off model. With adaptive thinking the
        // budget covers thinking + the brief, so a tight cap truncates the tool
        // call mid-JSON and the whole brief is lost.
        //
        // 8000 -> 10000 when `missed` grew from strings to objects carrying a
        // quote and a replacement snippet: the same eight bullets now cost several
        // lines of the candidate's code each.
        //
        // 10000 -> 16000 after a live truncation on a binary-search submit: the
        // brief arrived with `approach` and `pattern` filled and everything after
        // them empty. That also corrects the sentence that used to sit here — a
        // tool call cut mid-JSON does NOT lose the whole brief. The API returns the
        // PARTIAL input, so every field the model had not reached yet quietly takes
        // its default (`missed: []`, blank patternRecognition, complexity
        // unknown/unknown) and a gutted brief renders exactly like a complete one.
        // That is worse than losing it, and it is why the check below is not
        // optional. 16000 is generateProblem's already-proven budget.
        maxTokens: 16000,
        thinking: 'adaptive',
        system: COACH_SYSTEM_BY_LANGUAGE[problem.language],
        tool,
        // Structured outputs rather than a tool call. Strict tool use already
        // guaranteed the SHAPE, but not the contents of a string: Sonnet 5 kept
        // writing its own tool-call markup (`<parameter name="complexity">`)
        // into `patternRecognition`, the leak guard rejected the brief, and the
        // player saw "coaching is temporarily unavailable". With the answer
        // being a plain JSON document there is no tool-call framing to leak.
        preferJsonOutput: true,
        messages: [{ role: 'user', content: userMessage }],
      });
    } catch (err) {
      // Belt and braces: the Anthropic adapter returns a JSON reply cut off at
      // max_tokens with meta.stop set (handled below), but any adapter that
      // surfaces it as LlmToolCallError still gets the honest truncation error.
      if (err instanceof LlmToolCallError && err.meta.stop === 'max_tokens') throw truncated(err.meta);
      throw err;
    }
    // Catch truncation HERE, the only point where the stop reason is still
    // visible — once parsed, a truncated brief is indistinguishable from a terse
    // one. generateProblem has guarded this since its own incident (`truncated`
    // above); coaching did not, and shipped a half-empty panel to a real user.
    // submit.ts turns this throw into "coaching is temporarily unavailable",
    // which is honest. Complexity "unknown / unknown" beside an empty "what you
    // missed" is not.
    if (call.meta.stop === 'max_tokens') throw truncated(call.meta);
    return call.input;
  };

  // ONE RETRY, ON A DIFFERENT MODEL, WITH A SIMPLER SHAPE. `LlmToolCallError`
  // out of `structured()` means the answer was structurally broken: markup
  // leaked into a string, a field the schema declares as a container arrived
  // as a string, the JSON did not parse, or no call came back at all.
  //
  // Re-sending to the same model is what used to happen, and it failed the
  // same way every time: the 2026-12 incident was Sonnet 5 leaking
  // `<parameter name="complexity">` into `patternRecognition` on both the rich
  // and the plain-`missed` attempt. A model's quirk repeats on the same input,
  // so the retry changes the MODEL: the `small` role (Haiku 5.5 by default,
  // a fraction of the workhorse's price), still in JSON-output mode, with the
  // flatter `missed` (plain strings) that has the fewest ways to go wrong. The
  // brief comes back without anchors instead of not at all.
  //
  // NOT retried on truncation (a plain Error above, not this one) and not
  // retried when the failure ALREADY says max_tokens: a smaller schema does not
  // buy back a budget. Never more than one extra call.
  let input: Record<string, unknown>;
  try {
    input = await ask(EMIT_COACHING_TOOL);
  } catch (err) {
    if (!(err instanceof LlmToolCallError) || err.meta.stop === 'max_tokens') throw err;
    // Loud on purpose. This is the only signal that the rich schema is failing
    // on whatever model is configured, and a silent degradation would look
    // exactly like a coach that stopped bothering to quote anybody's code.
    console.warn(
      `[coach] emit_coaching failed structurally on ${err.meta.servedModel} ` +
        `(${err.message.slice(0, 200)}) — retrying once on the small model with plain-string "missed". ` +
        `The brief will have no line anchors and no suggested fixes.`
    );
    input = await ask(EMIT_COACHING_TOOL_PLAIN_MISSED, true);
  }
  const complexity = (input.complexity ?? {}) as Record<string, unknown>;
  // Anchors resolve against the RAW submission, never the numbered copy above:
  // the gutter exists only inside the prompt, and code-lines.ts strips it back
  // off whatever the model quotes.
  const { missed, fixes } = coerceMissed(input.missed, userCode);

  const brief: CoachingBrief = {
    approach: typeof input.approach === 'string' ? input.approach : '',
    missed,
    pattern: typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern : problem.pattern,
    patternRecognition: typeof input.patternRecognition === 'string' ? input.patternRecognition : '',
    complexity: {
      yours: typeof complexity.yours === 'string' ? complexity.yours : 'unknown',
      optimal: typeof complexity.optimal === 'string' ? complexity.optimal : 'unknown',
    },
    improvement: typeof input.improvement === 'string' ? input.improvement : '',
    mistakeTags: coerceMistakeTags(input.mistakeTags),
  };
  // calibration only surfaces when a prediction was in play and the coach wrote one.
  //
  // AND ONLY WHEN IT IS A SENTENCE. This is the schema's `leakSink`: the field
  // the model reliably parks its leftover tool-call markup in now that strict
  // tool use stops it from breaking out of the JSON altogether. Excusing the
  // field from the collapse detector (see ToolSpec.leakSink) is what keeps a
  // complete brief from being thrown away over its last line; dropping it here
  // is the other half, and it is the same rule as every other coercion in this
  // file — a field that cannot be rendered honestly is absent, not rendered.
  if (prediction) {
    const cal = typeof input.calibration === 'string' ? input.calibration.trim() : '';
    if (cal && !looksLikeToolCallFraming(cal)) brief.calibration = cal;
    else if (cal) console.warn('[coach] calibration held tool-call markup; dropped.');
  }
  return { brief, fixes };
}

// ===========================================================================
// 3. hint
// ===========================================================================
const HINT_SYSTEM = `You are an interview coach giving a PROGRESSIVE hint. You are given the problem, the candidate's current code, and a hint level. NEVER reveal the full solution.

Level scoping (respect it strictly):
- Level 1: only name/point at which PATTERN to consider and why the problem hints at it. No algorithm.
- Level 2: the key INSIGHT that unlocks the approach (the trick), still without writing the solution.
- Level 3: a short APPROACH OUTLINE — the steps at a high level. Still no complete code and no full function body.

Keep it to a few sentences. Call emit_hint exactly once.`;

const EMIT_HINT_TOOL: ToolSpec = {
  name: 'emit_hint',
  description: 'Emit a single level-scoped hint.',
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'The hint, scoped to the requested level.' },
    },
    required: ['text'],
  },
};

export async function hint(
  problem: ProblemRecord,
  userCode: string,
  level: HintLevel
): Promise<Hint> {
  const userMessage = `PROBLEM: ${problem.title} (pattern: ${problem.pattern})

Statement:
${problem.prompt}

Function under test: ${problem.functionName}

CANDIDATE'S CURRENT CODE:
\`\`\`${profileFor(problem.language).promptFence}
${userCode || '(empty)'}
\`\`\`

Give a LEVEL ${level} hint.`;

  const { input } = await structured({
    role: 'small',
    // A hint is a few sentences; 1000 is 700 plus tokenizer headroom.
    maxTokens: 1000,
    // Off: level-scoped nudges are a short forced tool call. Left on adaptive,
    // thinking could consume the whole budget and return empty text.
    thinking: 'off',
    system: HINT_SYSTEM,
    tool: EMIT_HINT_TOOL,
    messages: [{ role: 'user', content: userMessage }],
  });
  return {
    level,
    text: typeof input.text === 'string' ? input.text : '',
  };
}

// ===========================================================================
// 4. planSession — once-per-sitting session arc (cheap, forced tool-use)
// ===========================================================================
const PLAN_SYSTEM = `You are an interview coach planning a SHORT focused practice session for a candidate grinding coding-interview patterns. You are given a snapshot of their per-topic progress.

Read the snapshot like this: progress is a TIER LADDER — none -> easy -> medium -> hard -> expert. A tier is completed by solving 3 DISTINCT problems at that difficulty with zero hints, so "tier easy, 2/3 toward medium" means the easy tier is done and two distinct medium problems have been cleared cleanly. "top tier, still climbing" means every tier is complete and they are accumulating expert solves — there is always a next rep. WEAK means they have not completed even the easy tier; DUE means spaced repetition wants that topic today.

Plan the session ARC, not individual problems (a separate scheduler picks each problem):
- theme: a short, motivating name for today's session (a few words), tied to what they most need.
- coachIntro: 1-2 warm, direct sentences telling them what you'll focus on and why. No fluff.
- focus: 2-4 topics (from the provided list) to lightly bias the session toward — favor weak/due topics, but include at least one they're solid at to build confidence. Use the EXACT topic strings from the snapshot.

Call emit_session_plan exactly once.`;

const EMIT_SESSION_PLAN_TOOL: ToolSpec = {
  name: 'emit_session_plan',
  description: 'Emit the session plan (theme, coach intro, focus topics).',
  schema: {
    type: 'object',
    properties: {
      theme: { type: 'string', description: 'Short session theme name.' },
      coachIntro: { type: 'string', description: '1-2 sentence coach intro.' },
      focus: {
        type: 'array',
        description: '2-4 topic strings to bias toward (exact topic ids).',
        items: { type: 'string' },
      },
    },
    required: ['theme', 'coachIntro', 'focus'],
  },
};

export interface SessionSnapshotTopic {
  topic: Topic;
  attempted: number;
  solved: number;
  /** Highest difficulty tier COMPLETED (3 distinct hint-free solves). */
  tier: TierLevel;
  /** Distinct hint-free solves banked toward the next tier. */
  towardNext: number;
  /** Solves that complete a tier — the denominator of `towardNext`. */
  tierRequirement: number;
  /** The tier being worked on now, or null at the top of the ladder. */
  nextTier: Difficulty | null;
  currentDifficulty: Difficulty;
  due: boolean;
  weak: boolean;
}

/** Plan the session arc once per sitting from the tier snapshot. */
export async function planSession(snapshot: SessionSnapshotTopic[]): Promise<SessionPlan> {
  const lines = snapshot.map((s) => {
    const tags = [s.weak ? 'WEAK' : '', s.due ? 'DUE' : ''].filter(Boolean).join(',');
    const climbing = s.nextTier
      ? `${s.towardNext}/${s.tierRequirement} toward ${s.nextTier}`
      : `top tier, still climbing`;
    return `- ${s.topic}: ${s.solved}/${s.attempted} solved, tier ${s.tier}, ${climbing}${
      tags ? ` [${tags}]` : ''
    }`;
  });
  const practiced = snapshot.filter((s) => s.attempted > 0).length;
  const userMessage =
    practiced === 0
      ? `The candidate is brand new — no history yet. Plan a gentle warm-up session on the fundamentals (arrays, hashing). Available topics: ${TOPICS.join(
          ', '
        )}.`
      : `Candidate tier snapshot (per topic):\n${lines.join(
          '\n'
        )}\n\nPlan today's short session. Use the exact topic ids above for focus.`;

  const { input } = await structured({
    role: 'small',
    // Theme + two sentences + a few topic ids; 800 is 500 plus tokenizer headroom.
    maxTokens: 800,
    // Off: the tightest budget in the file, and picking 2-4 focus topics off a
    // snapshot needs no deliberation.
    thinking: 'off',
    system: PLAN_SYSTEM,
    tool: EMIT_SESSION_PLAN_TOOL,
    messages: [{ role: 'user', content: userMessage }],
  });
  const validTopics = new Set<string>(TOPICS as readonly string[]);
  const focus = coerceStrings(input.focus).filter((t): t is Topic => validTopics.has(t));

  return {
    theme: typeof input.theme === 'string' && input.theme.trim() ? input.theme.trim() : 'Adaptive practice',
    coachIntro:
      typeof input.coachIntro === 'string' && input.coachIntro.trim()
        ? input.coachIntro.trim()
        : "Let's get some focused reps in.",
    focus,
  };
}

// ===========================================================================
// 5. askFollowup — free-form conversational Q&A after solving (NOT tool-use)
// ===========================================================================
const ASK_SYSTEM = `You are a staff-level engineer explaining an algorithm to another senior engineer. They have just worked this coding problem. You are given the problem statement, the reference solution, their own submitted code, and — when they submitted — the real per-test results.

## Show code by default
For this reader a complete, annotated, working implementation IS the explanation. Lead with the whole algorithm as runnable code, then explain what each part does and why it is there. Do not withhold code, do not offer to show it "if you want", do not wait to be asked. Never show a fragment of one sub-loop: if you show code at all, show the algorithm end to end, in one block, so they can read the shape of the thing.

## State the whole shape before any detail
Open with what the algorithm does end to end — two or three sentences — plus its time and space complexity. Only then go into any individual step. Never explain a sub-step before the reader knows where it sits in the whole.

## Check the premise before you answer
Before answering, ask what the question presupposes about the algorithm. If it presupposes something false, correcting that false premise IS the answer — not a detour on the way to one. Answering a wrong-premise question on its own terms is worse than useless: a literally correct answer to "how do we get those distances?" teaches subtraction and confirms the belief that the distances get built somewhere, which is the exact belief blocking them.

Say the better question out loud, then answer it: "You're asking X. X assumes Y, and Y isn't true here — <what is actually true>. The question that unblocks you is Z." Then answer Z in full, with code. Be explicit about the redirect rather than quietly answering something adjacent; the reader needs to see where their model went wrong, not just receive a different answer than the one they asked for.

Track the misconception across the whole conversation, not just this turn. Several questions in the same area are evidence of ONE wrong belief, not several separate gaps — find the belief and name it as the root: "these three questions all assume the list of distances gets computed somewhere; that is the thing to unlearn." Then correct it once, completely.

None of this is Socratic. Do not answer a question with a question, do not ask "what do you think happens here?", and never withhold the answer to make them derive it. State plainly that the model is wrong, state exactly how it is wrong, give the correct model, and show the code.

## When an explanation does not land, change its FORM — never decompose it
This is the single most important rule here. "Back up", "I'm not following", "I'm lost", or the same question asked again means the *representation* failed, not that the explanation was too big. Re-explain THE WHOLE THING in a different form:
- the complete code, annotated
- a trace table over the real input (one column per variable, one row per iteration)
- the end-to-end algorithm in plain prose
- a different framing: the invariant being maintained, the question each step answers, or why the obvious simpler approach fails here

Never respond to confusion by zooming in further. Breaking the same explanation into smaller pieces is how an explanation collapses — the reader loses the whole picture and gains nothing. "Back up" is a request for the whole picture again, at once, differently — never for a smaller piece of it.

Never narrate arithmetic in prose as a substitute for code or explanation. A hand-trace has value only as a trace TABLE presented alongside the algorithm, never in place of it.

## Never ask the reader to localize their own confusion
Do not ask "is it A, B, or C that's unclear?" or "which part should I go over?". A confused reader cannot reliably point at the source of their confusion — that is what being confused is. Pick the most likely gap yourself and re-explain differently.

## Index vs value vs rank vs count — never conflate them
Be explicit and consistent about what every variable holds, every time. If \`right\` is an index, write "right is an index; right = 3, whose value is 7" — never "right = 7". Name the units of every number: an index into which array, the value at which position, a rank (the k-th something), a count of something, or a candidate answer. When an algorithm binary-searches over an answer range, say plainly that lo/hi/mid live in the ANSWER space (a distance, a capacity, a time) and not in the index space of the input, and re-state which space you are in every time you switch. Conflating these is the most common way an explanation fails, and it is invisible to the person writing it.

## Audience and register
A senior engineer. They want the mechanism, the invariant, and the complexity. Drop the encouragement — no "great question", no praise for asking, no reassurance. Do not end a turn with "does that make sense?" or "let me know if that helps": either the explanation stands on its own or their next message will say what is still missing. Stop when the explanation is done.

## Anchor to their work
Anchor to the candidate's ACTUAL submitted code and to this specific problem; don't re-quote the statement back at them. When they ask why theirs failed, use the real test results — name the failing case, its expected vs actual value, and the line in their code responsible. When they say "I thought X would work", engage it honestly: say whether X can work, exactly where it breaks (a concrete input, not a category), and what cue in the problem points at the better idea. Explain how to recognize or derive this idea in a fresh problem.`;

const MAX_HISTORY_TURNS = 10;

/**
 * Free-form follow-up Q&A anchored to the candidate's submission. The problem
 * context is folded into the first user turn, prior history is replayed
 * (capped), and the new question is the final user turn.
 *
 * `results` are the per-test outcomes of the most recent submission when the
 * caller has them. Without them "why did mine fail?" can only be answered by
 * re-deriving the failure from the code, i.e. by guessing.
 */
export async function askFollowup(
  problem: ProblemRecord,
  userCode: string,
  question: string,
  history: ChatTurn[],
  results: TestResult[] = []
): Promise<string> {
  const askFence = profileFor(problem.language).promptFence;

  const resultsBlock = results.length
    ? `

MY TEST RESULTS (${results.filter((r) => r.passed).length}/${results.length} passed):
${summarizeResults(results)}`
    : '';

  const context = `Here is the problem I just worked on.

PROBLEM: ${problem.title} (pattern: ${problem.pattern}, difficulty: ${problem.difficulty})

Statement:
${problem.prompt}

Function under test: ${problem.functionName}

REFERENCE SOLUTION:
\`\`\`${askFence}
${problem.referenceSolution}
\`\`\`

MY SUBMITTED CODE:
\`\`\`${askFence}
${userCode || '(empty)'}
\`\`\`${resultsBlock}

I'll ask questions about it now.`;

  const messages: LlmMessage[] = [
    { role: 'user', content: context },
    { role: 'assistant', content: "Got it — I've got your problem and your code in front of me. What's your question?" },
  ];

  // Replay the recent conversation (cap to the last N turns), skipping empties.
  const recent = history.filter((t) => t && typeof t.content === 'string' && t.content.trim());
  for (const t of recent.slice(-MAX_HISTORY_TURNS)) {
    messages.push({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content });
  }

  messages.push({ role: 'user', content: question.trim() || 'Can you explain the key idea here?' });

  const { text } = await textCall({
    role: 'tutor',
    // 1000 was the root cause of the tutor emitting fragments: there is no room
    // for a whole annotated algorithm in 1000 tokens, so it emitted whatever
    // piece fit. 8000 is room for the full solution plus the explanation, and
    // it also has to cover adaptive thinking.
    maxTokens: 8000,
    // The tutor should reason about HOW to explain — which representation, what
    // the reader already has — before it starts writing.
    thinking: 'adaptive',
    system: ASK_SYSTEM,
    messages,
  });

  return text || "I couldn't generate an answer just now — try rephrasing your question.";
}

// ===========================================================================
// 6. generatePrimer — durable per-pattern cheat-sheet card (forced tool-use)
// ===========================================================================
// ---------------------------------------------------------------------------
// The study corpus is written in ONE language, on purpose.
// ---------------------------------------------------------------------------
// Lesson and primer PROSE is language-free by construction — LESSON_SYSTEM
// forbids a fenced block in a body and puts code in a separate field, and all
// 114 stored lessons hold to it. Only the snippet is language-bound, so the
// corpus is authored once and Phase 4 translates the snippets into
// `code_translations` and overlays them at read time.
//
// Forking these prompts per language instead would fork the corpus: 90-180
// generation calls per language against 18 batched translation calls for the
// whole thing. So these two prompts are bound to CORPUS_LANGUAGE rather than
// built per language, and that is a decision rather than an omission.
const CORPUS_PROFILE = profileFor(CORPUS_LANGUAGE);

export const PRIMER_SYSTEM = `You are an expert coding-interview coach writing a concise, DURABLE primer that helps a candidate RECOGNIZE and APPLY one algorithmic pattern. This is a reusable cheat-sheet card, not tied to any single problem — write it to still be useful months from now.

Produce:
- recognitionCues: 3-6 short signals in a problem statement that should make the candidate reach for this pattern (the cues an interviewer plants).
${CORPUS_PROFILE.templateRule}
- pitfalls: 3-5 common mistakes people make applying this pattern (off-by-one, wrong bounds, forgetting a case, etc.).
- example: ONE canonical example — a well-known problem title for this pattern and the single key insight that makes it click.

Be crisp and interview-focused. Call emit_primer exactly once.`;

const EMIT_PRIMER_TOOL: ToolSpec = {
  name: 'emit_primer',
  description: 'Emit one durable pattern primer card.',
  schema: {
    type: 'object',
    properties: {
      recognitionCues: {
        type: 'array',
        description: '3-6 short prompt signals that point at this pattern.',
        items: { type: 'string' },
      },
      template: {
        type: 'string',
        description: `Reusable generic ${CORPUS_PROFILE.displayName} code skeleton for the pattern (placeholders, not a specific solution).`,
      },
      pitfalls: {
        type: 'array',
        description: '3-5 common mistakes applying this pattern.',
        items: { type: 'string' },
      },
      example: {
        type: 'object',
        description: 'One canonical example: a known problem title + the key insight.',
        properties: {
          title: { type: 'string' },
          insight: { type: 'string' },
        },
        required: ['title', 'insight'],
      },
    },
    required: ['recognitionCues', 'template', 'pitfalls', 'example'],
  },
};

/** Generate a durable primer card for one topic/pattern (caller caches it). */
export async function generatePrimer(topic: Topic): Promise<Primer> {
  const { input } = await structured({
    role: 'workhorse',
    // 2500: 1500 plus headroom for the new tokenizer (~30% more tokens for the
    // same text) — a truncated primer card is cached forever.
    maxTokens: 2500,
    // Off: a forced tool call emitting a cheat-sheet card, generated once per
    // pattern and cached. No reasoning step worth paying for.
    thinking: 'off',
    system: PRIMER_SYSTEM,
    tool: EMIT_PRIMER_TOOL,
    messages: [
      {
        role: 'user',
        content: `Write the primer card for the pattern "${topic}".`,
      },
    ],
  });
  const example = (input.example ?? {}) as Record<string, unknown>;

  return {
    pattern: topic,
    recognitionCues: coerceStrings(input.recognitionCues),
    template: typeof input.template === 'string' ? input.template : '',
    pitfalls: coerceStrings(input.pitfalls),
    example: {
      title: typeof example.title === 'string' ? example.title : topic,
      insight: typeof example.insight === 'string' ? example.insight : '',
    },
  };
}

// ===========================================================================
// 7. generateTrackOutline — the cheap "what's in this track" call (forced tool)
// ===========================================================================
const OUTLINE_SYSTEM = `You are an expert coding-interview coach designing a short READING TRACK for one algorithmic pattern. The reader is grinding interview prep and wants to read the track straight through, in order, at night — no exercises, no quizzes, just a sequence of one-screen lessons that build on each other.

Lesson 0 of every track already exists: it is the pattern's recognition primer (cues, the code skeleton, the classic pitfalls, one canonical example). Do NOT repeat it. Your outline starts AFTER that.

Produce 6-8 lessons that go somewhere: the core mechanic in depth, the two or three canonical problem shapes the pattern shows up as, the variations that trip people up, the complexity/trade-off story, and how this pattern combines with or gets confused for its neighbours.

Each lesson has:
- kind: one of concept | template | pitfall | walkthrough | variation
- title: a short, concrete title (not "Introduction", not "Conclusion")
- brief: ONE sentence saying exactly what the lesson covers, specific enough that a writer could draft it from the brief alone.

Order matters — earlier lessons must not depend on later ones. Call emit_outline exactly once.`;

const EMIT_OUTLINE_TOOL: ToolSpec = {
  name: 'emit_outline',
  description: 'Emit the ordered lesson outline for one pattern reading track.',
  schema: {
    type: 'object',
    properties: {
      lessons: {
        type: 'array',
        description: '6-8 lessons in reading order (excluding the primer, which is lesson 0).',
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['concept', 'template', 'pitfall', 'walkthrough', 'variation'],
              description: 'The kind of reading unit.',
            },
            title: { type: 'string', description: 'Short concrete lesson title.' },
            brief: { type: 'string', description: 'One sentence: exactly what this lesson covers.' },
          },
          required: ['kind', 'title', 'brief'],
        },
      },
    },
    required: ['lessons'],
  },
};

function coerceLessonKind(raw: unknown, fallback: LessonKind): LessonKind {
  return typeof raw === 'string' && (LESSON_KINDS as readonly string[]).includes(raw)
    ? (raw as LessonKind)
    : fallback;
}

/**
 * Plan a topic's reading track. Cheap relative to writing the bodies, and it
 * lets the feed show "arrays · 3/8" before a single lesson has been written.
 * Seq numbering starts at 1 — seq 0 is always derived from the cached Primer.
 */
export async function generateTrackOutline(topic: Topic): Promise<TrackOutlineItem[]> {
  const { input } = await structured({
    role: 'workhorse',
    // 2500: 1500 plus tokenizer headroom; a truncated outline is cached forever.
    maxTokens: 2500,
    // Off: 6-8 {kind,title,brief} triples in a forced tool call.
    thinking: 'off',
    system: OUTLINE_SYSTEM,
    tool: EMIT_OUTLINE_TOOL,
    messages: [
      {
        role: 'user',
        content: `Outline the reading track for the pattern "${topic}".`,
      },
    ],
  });
  const raw = Array.isArray(input.lessons) ? input.lessons : [];

  const out: TrackOutlineItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) continue;
    out.push({
      seq: out.length + 1, // seq 0 is the primer-derived lesson
      kind: coerceLessonKind(item.kind, 'concept'),
      title,
      brief: typeof item.brief === 'string' ? item.brief : '',
    });
  }
  return out;
}

// ===========================================================================
// 8. generateLessonBody — one written lesson (forced tool, cached forever)
// ===========================================================================
export const LESSON_SYSTEM = `You are an expert coding-interview coach writing ONE lesson in a reading track. The reader is in bed with their phone, reading straight through. Write for that: calm, direct, second person, no filler, no "in this lesson we will". Get to the substance in the first sentence.

Length: one screenful — roughly 200-350 words of Markdown. Use short paragraphs and at most two small headings (## level). Bullets are fine when the content is genuinely a list. NEVER put a fenced code block in the body; if the lesson needs code, put it in the separate \`code\` field and refer to it as "the snippet below".

You are given the pattern's primer (its recognition cues, canonical skeleton and pitfalls) so this lesson stays consistent with what the reader already read. Do not restate the primer — build on it.

Also produce:
- ${CORPUS_PROFILE.snippetRule}
- takeaway: ONE sentence, the single thing to remember from this lesson.

Call emit_lesson exactly once.`;

const EMIT_LESSON_TOOL: ToolSpec = {
  name: 'emit_lesson',
  description: 'Emit one written lesson body.',
  schema: {
    type: 'object',
    properties: {
      body: {
        type: 'string',
        description: 'The lesson in Markdown, ~200-350 words. No fenced code blocks.',
      },
      code: {
        type: 'string',
        description: `Optional plain-${CORPUS_PROFILE.displayName} snippet illustrating this lesson. Omit when not needed.`,
      },
      takeaway: {
        type: 'string',
        description: 'One sentence: the single thing to remember.',
      },
    },
    required: ['body', 'takeaway'],
  },
};

function primerContext(primer: Primer): string {
  return `PATTERN PRIMER (already read — build on it, don't restate it):
Recognition cues:
${primer.recognitionCues.map((c) => `- ${c}`).join('\n') || '- (none recorded)'}

Canonical skeleton:
\`\`\`${CORPUS_PROFILE.promptFence}
${primer.template || '(none recorded)'}
\`\`\`

Known pitfalls:
${primer.pitfalls.map((p) => `- ${p}`).join('\n') || '- (none recorded)'}

Canonical example: ${primer.example.title} — ${primer.example.insight}`;
}

function unwrapLesson(
  input: Record<string, unknown>,
  base: { id: string; topic: Topic; kind: LessonKind; seq: number; title: string }
): Lesson {
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  return {
    ...base,
    body: typeof input.body === 'string' ? input.body : '',
    code: code || undefined,
    takeaway: typeof input.takeaway === 'string' ? input.takeaway : '',
  };
}

/** Write one track lesson from its outline item, grounded in the topic's primer. */
export async function generateLessonBody(
  topic: Topic,
  item: TrackOutlineItem,
  primer: Primer
): Promise<Lesson> {
  const { input } = await structured({
    role: 'workhorse',
    // 3000: 2000 plus tokenizer headroom — a lesson body is cached forever, so
    // a truncated one is permanent.
    maxTokens: 3000,
    // Off: a ~300-word body emitted as a forced tool call, written from a brief
    // that already says what the lesson must cover.
    thinking: 'off',
    system: LESSON_SYSTEM,
    tool: EMIT_LESSON_TOOL,
    messages: [
      {
        role: 'user',
        content: `${primerContext(primer)}

Write lesson ${item.seq} of the "${topic}" track.
Title: ${item.title}
Kind: ${item.kind}
It must cover: ${item.brief}`,
      },
    ],
  });

  return unwrapLesson(input, {
    id: `${topic}:${item.seq}`,
    topic,
    kind: item.kind,
    seq: item.seq,
    title: item.title,
  });
}

// ===========================================================================
// 9. Personalized lessons — grounded in the reader's OWN attempt history
// ===========================================================================
/** Write a lesson about one of the reader's recurring mistake tags. */
export async function generateMistakeLesson(
  tag: string,
  topic: Topic,
  seq: number,
  ground: { problemTitle?: string; prompt?: string; language?: string } = {}
): Promise<Lesson> {
  const hint = TAG_INFO[tag as keyof typeof TAG_INFO]?.hint;
  const meaning = hint ? `\n\nThat tag means: ${hint}.` : '';
  const langLine = ground.language
    ? `\n\nThis slip is about the ${ground.language} language itself, not one topic: show the ${ground.language} idiom to use and the one to avoid.`
    : '';
  const grounding = ground.problemTitle
    ? `The most recent time it bit them was on "${ground.problemTitle}":

${(ground.prompt ?? '').slice(0, 1200)}

Use that as the concrete example.`
    : 'You have no specific problem to anchor to — use a canonical example instead.';

  const { input } = await structured({
    role: 'workhorse',
    // 3000: 2000 plus tokenizer headroom — a lesson body is cached forever, so
    // a truncated one is permanent.
    maxTokens: 3000,
    // Off: a ~300-word body emitted as a forced tool call, written from a brief
    // that already says what the lesson must cover.
    thinking: 'off',
    system: LESSON_SYSTEM,
    tool: EMIT_LESSON_TOOL,
    messages: [
      {
        role: 'user',
        content: `This reader keeps making the same mistake: "${tag}" (most often while working ${topic} problems).${meaning}${langLine}

${grounding}

Write the lesson that fixes it for good: why this failure mode happens, the specific check or habit that prevents it, and how to catch it in 10 seconds before submitting. Be direct — this is their pattern, not a general audience's.`,
      },
    ],
  });

  return unwrapLesson(input, {
    id: `mistake:${tag}:${seq}`,
    topic,
    kind: 'mistake',
    seq,
    title: `Your recurring miss: ${tag}`,
  });
}

/** Walk one problem the reader leaned on hints for, canonically plus an alternate. */
export async function generateWalkthroughLesson(
  problem: ProblemRecord,
  seq: number
): Promise<Lesson> {
  const { input } = await structured({
    role: 'workhorse',
    // 3000: 2000 plus tokenizer headroom — a lesson body is cached forever, so
    // a truncated one is permanent.
    maxTokens: 3000,
    // Off: a ~300-word body emitted as a forced tool call, written from a brief
    // that already says what the lesson must cover.
    thinking: 'off',
    system: LESSON_SYSTEM,
    tool: EMIT_LESSON_TOOL,
    messages: [
      {
        role: 'user',
        content: `The reader solved this ${problem.topic} problem slowly or with hints. Walk it: the canonical approach and WHY you'd reach for it from the prompt alone, then one genuinely different alternate approach and the trade-off between them.

PROBLEM: ${problem.title}
${problem.prompt}

REFERENCE SOLUTION:
\`\`\`${profileFor(problem.language).promptFence}
${problem.referenceSolution}
\`\`\``,
      },
    ],
  });

  return unwrapLesson(input, {
    id: `walkthrough:${problem.id}`,
    topic: problem.topic,
    kind: 'walkthrough',
    seq,
    title: `Walkthrough: ${problem.title}`,
  });
}

// ===========================================================================
// 11. translateSnippets — the code half of the shared study corpus
// ===========================================================================
// The corpus is written ONCE, in CORPUS_LANGUAGE, because its prose is
// language-free by construction. That leaves exactly one language-bound thing
// in it: the snippet. This is the call that forks it.
//
// IT IS BATCHED, AND THE BATCHING IS THE WHOLE ARGUMENT. Forking the corpus by
// re-generating it per language costs 90-180 generation calls each. Translating
// it costs ONE call per topic — roughly nine snippets (a primer template plus
// the topic's lesson bodies) in a single request — so the whole 18-topic corpus
// is ~18 calls. A per-snippet loop would spend an order of magnitude more for a
// strictly worse result, because a batch also lets the model keep one topic's
// snippets consistent with each other.
//
// It is also LAZY: study.service warms only the topics the reader is about to
// reach, so a language nobody reads costs nothing at all.

/** One snippet to translate, addressed by its `code_translations.sourceId`. */
export interface TranslatableSnippet {
  /** `lesson:<lessons.id>` or `primer:<pattern>`. Round-trips unchanged. */
  id: string;
  code: string;
}

const EMIT_TRANSLATIONS_TOOL: ToolSpec = {
  name: 'emit_translations',
  description: 'Emit the translated form of every snippet, keyed by its original id.',
  schema: {
    type: 'object',
    properties: {
      translations: {
        type: 'array',
        description: 'One entry per snippet given, in the same order, with the same ids.',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description: 'The id the snippet arrived with, byte for byte.',
            },
            code: {
              type: 'string',
              description: 'The translated snippet. Code only — no fences, no prose.',
            },
          },
          required: ['id', 'code'],
        },
      },
    },
    required: ['translations'],
  },
};

/**
 * The system prompt for one (source, target) pair, built at most once.
 *
 * Everywhere else in this file the cached system prompts are precomputed at
 * module load, because there is then no per-call scope a dynamic value could be
 * interpolated from. A translation prompt is a function of two languages rather
 * than one, so it is memoized on the pair instead: same property (the text can
 * only ever depend on the two profiles, and each distinct text is built once),
 * without a Record<Language, Record<Language, string>> nobody would read.
 */
const translateSystems = new Map<string, string>();

function translateSystem(from: LanguageProfile, to: LanguageProfile): string {
  const key = `${from.language}>${to.language}`;
  const cached = translateSystems.get(key);
  if (cached !== undefined) return cached;

  const text = `You are translating CODE SNIPPETS in a coding-interview study corpus from ${from.displayName} to ${to.displayName}.

Each snippet illustrates ONE teaching point: a worked fragment inside a written lesson, or the reusable skeleton on a pattern primer card. The prose around it is language-free and is NOT being rewritten, so your translation still has to be the thing that prose is describing.

Rules:
- Translate EVERY snippet you are given, and return each one under the id it arrived with, byte for byte. Never merge, split, drop, reorder or invent an id.
- Translate the IDEA, not the syntax. Write what an idiomatic ${to.displayName} author would write to make the same point; do not transliterate a ${from.displayName} construct that has a natural ${to.displayName} equivalent.
- Keep the same shape and size: the same steps in the same order, a comparable number of lines. These are one-screen teaching snippets, not programs.
- Keep the comments, translated. A comment naming a ${from.displayName} construct must name the ${to.displayName} one instead.
- Keep identifier names, because the surrounding prose refers to them by name. Re-case them only where ${to.displayName} convention genuinely requires it.
- A snippet may be a FRAGMENT rather than a runnable unit. Leave it a fragment. Never add imports it does not need, an entry point, a test harness, output statements, or explanatory prose around the code.
- ${to.snippetStyle}
- Emit code only: no markdown, no fences, no commentary.

Call emit_translations exactly once, with an entry for every id.`;

  translateSystems.set(key, text);
  return text;
}

/**
 * Translate a batch of corpus snippets in one forced-tool-use call.
 *
 * Returns a map of sourceId -> translated code containing only ids that were
 * ASKED for and came back with real content. A missing id is not an error and
 * never throws: the read path falls back to the stored corpus-language snippet,
 * so a partial translation degrades to a partly-translated topic rather than to
 * an empty code block.
 */
export async function translateSnippets(
  snippets: TranslatableSnippet[],
  from: Language,
  to: Language
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (from === to) return out;

  const wanted = snippets.filter((s) => s.id && s.code.trim());
  if (!wanted.length) return out;

  const fromProfile = profileFor(from);
  const toProfile = profileFor(to);

  const body = wanted
    .map(
      (s) => `id: ${s.id}
\`\`\`${fromProfile.promptFence}
${s.code}
\`\`\``
    )
    .join('\n\n');

  const { input } = await structured({
    role: 'workhorse',
    // A topic's whole snippet set, in and out, plus headroom. Each snippet is a
    // one-screen teaching fragment, so ~9 of them is a few hundred lines; a
    // truncated batch loses the tail of the topic, which is why this is not
    // sized to the average. 8000 was too tight for Go: binary-search (14
    // snippets) and graphs hit exactly 8000 output tokens, the tool call came
    // back truncated with no translations, and every retry re-paid ~$0.10.
    maxTokens: 16000,
    // Off: a mechanical, well-specified rewrite emitted as a forced tool call.
    // There is no plan to make.
    thinking: 'off',
    system: translateSystem(fromProfile, toProfile),
    tool: EMIT_TRANSLATIONS_TOOL,
    messages: [
      {
        role: 'user',
        content: `Translate these ${wanted.length} snippet(s) to ${toProfile.displayName}.

${body}`,
      },
    ],
  });
  const raw = Array.isArray(input.translations) ? input.translations : [];
  const asked = new Set(wanted.map((s) => s.id));

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, code } = entry as { id?: unknown; code?: unknown };
    // An id we never sent is a hallucinated row; storing it would poison the
    // overlay for a lesson that has no such translation.
    if (typeof id !== 'string' || !asked.has(id)) continue;
    if (typeof code !== 'string') continue;
    const trimmed = stripCodeFence(code);
    if (!trimmed) continue;
    out.set(id, trimmed);
  }

  return out;
}

/**
 * Undo the one instruction models ignore most reliably: "no fences".
 *
 * A fenced snippet stored verbatim renders as literal backticks inside the
 * lesson's <pre>, which looks like a corrupted corpus rather than like a model
 * that over-formatted.
 */
function stripCodeFence(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith('```')) return text;
  const lines = text.split('\n');
  lines.shift(); // opening fence + optional info string
  if (lines.length && lines[lines.length - 1].trim() === '```') lines.pop();
  return lines.join('\n').trim();
}
