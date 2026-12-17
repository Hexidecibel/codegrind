// =============================================================================
// llm.golden.test — the request bodies, byte for byte, key order included
// =============================================================================
// THIS IS THE CHECKPOINT FOR THE PROVIDER ABSTRACTION.
//
// Every LLM call in this app is one `messages.create` whose body was, until the
// abstraction landed, written out by hand at the call site. Moving those bodies
// behind an adapter is the one change that can silently regress the incumbent:
// nothing downstream would notice a dropped `cache_control`, a `thinking` that
// became adaptive, or — most expensively — a body whose keys came out in a
// different ORDER.
//
// Key order is load-bearing, not cosmetic. Anthropic's prompt cache keys on a
// PREFIX of the serialized request, and `tools` sits in front of `system`
// (llm.service.ts documents this at the precomputation of
// EMIT_PROBLEM_TOOL_BY_LANGUAGE). Reordering the body silently invalidates the
// cache on every request and nothing reports it — the app still works, and the
// bill goes up. So the assertion here is on the SERIALIZED body, not on a deep
// equality that would consider {a,b} and {b,a} the same thing.
//
// The fixture was captured from the pre-abstraction code, with a fake transport
// standing in for the SDK. Regenerate it — deliberately, never to make a red
// test go green — with:
//
//     bin/capture-llm-bodies
//
// The fake transport also stands in for the network, so this test costs nothing
// and needs no key beyond the presence check.

import { describe, it, expect, vi } from 'vitest';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { fakeReply, toolNameOf, schemaOf } from './__fixtures__/fake-reply.js';
import type {
  ProblemRecord,
  TestResult,
  Prediction,
  Primer,
  TrackOutlineItem,
  ChatTurn,
} from '../../shared/types.js';

const FIXTURE = fileURLToPath(
  new URL('./__fixtures__/llm-request-bodies.json', import.meta.url)
);
const UPDATE = process.env.CG_UPDATE_GOLDEN === '1';

// -----------------------------------------------------------------------------
// The fake transport.
// -----------------------------------------------------------------------------
// It records the outgoing body and answers with whatever the forced tool asked
// for, so every call site runs its real happy path — the body is captured AND
// the unwrapping still has to work.
const mocks = vi.hoisted(() => {
  const create = vi.fn();
  return { create };
});

vi.mock('@anthropic-ai/sdk', () => {
  class FakeAnthropic {
    messages = { create: mocks.create };
    constructor(_opts: unknown) {}
  }
  return { default: FakeAnthropic };
});

process.env.ANTHROPIC_API_KEY = 'test-key-not-used';

/** One canned tool result per tool name — enough for the real unwrapping to pass. */
const TOOL_RESULTS: Record<string, Record<string, unknown>> = {
  emit_problem: {
    title: 'Fixture Problem',
    prompt: 'Do the thing.',
    pattern: 'two-pointer',
    examples: [{ input: '[1,2]', output: '3' }],
    constraints: ['1 <= n <= 10'],
    functionName: 'solve',
    starterCode: 'function solve(a) {}',
    sampleTests: [{ name: 's1', args: [[1, 2]], expected: 3 }],
    hiddenTests: [{ name: 'h1', args: [[1, 2, 3]], expected: 6 }],
    referenceSolution: 'function solve(a) { return a.reduce((x, y) => x + y, 0); }',
  },
  emit_coaching: {
    approach: 'You scanned the array twice.',
    // Objects since `missed` grew an anchor. The quote is USER_CODE's only
    // line, verbatim, so the real resolveAnchor path runs during the capture
    // rather than being short-circuited by a quote that matches nothing.
    missed: [
      {
        note: 'the empty case',
        quote: 'function pairSum(nums, target) { return null; }',
        line: 1,
        fix: 'function pairSum(nums, target) { return []; }',
      },
    ],
    pattern: 'two-pointer',
    patternRecognition: 'Sorted input plus a target sum.',
    complexity: { yours: 'O(n^2) time, O(1) space', optimal: 'O(n) time, O(1) space' },
    improvement: 'Reach for the two-pointer invariant first.',
    mistakeTags: ['off-by-one'],
    calibration: 'You predicted O(n) but wrote O(n^2).',
  },
  emit_hint: { text: 'Think about what the sortedness buys you.' },
  emit_session_plan: {
    theme: 'Pointer discipline',
    coachIntro: "We'll drill the two-pointer invariant today.",
    focus: ['arrays', 'two-pointer'],
  },
  emit_primer: {
    recognitionCues: ['sorted input', 'pair sums'],
    template: 'let lo = 0, hi = n - 1;',
    pitfalls: ['moving both pointers at once'],
    example: { title: 'Two Sum II', insight: 'Sortedness makes the scan monotone.' },
  },
  emit_outline: {
    lessons: [{ kind: 'concept', title: 'The invariant', brief: 'What the two pointers maintain.' }],
  },
  emit_lesson: {
    body: 'The two pointers maintain an invariant.',
    code: 'let lo = 0;',
    takeaway: 'The invariant is the algorithm.',
  },
  emit_debrief: {
    verdict: 'Solid reps, loose complexity calls.',
    wins: ['Passed Pair Sum first submit'],
    fixes: [{ issue: 'Predicted O(n), wrote O(n^2)', action: 'Two sliding-window problems tomorrow' }],
    tomorrowFocus: { patterns: ['sliding-window'], mockKind: 'system-design' },
  },
  emit_recognize_check: {
    verdict: 'partly',
    missing: ['the sortedness invariant'],
    edgeCaseThatBites: 'duplicates at both ends',
    oneLineFix: 'Move the pointer on the side that makes the sum smaller.',
    keyInsight: 'Sorted input + pair target: a monotone two-ended scan.',
    optimalTime: 'O(n)',
    optimalSpace: 'O(1)',
  },
  emit_listen_hint: {
    pattern: 'sliding-window',
    thinkingVerdict: 'partly',
    hint: 'Look at "without repeating": what must stay true about the characters you are holding?',
  },
  emit_listen_extract: {
    outcome: 'found',
    problems: [{ title: 'Merge Intervals', statement: 'Given a list of intervals, merge all overlapping intervals.' }],
    followUps: [{ card: 'P1', constraint: 'What if the input is already sorted?' }],
    note: '',
  },
  emit_card_grade: {
    grade: 'shaky',
    why: 'Named the cache, not the invalidation.',
    missing: ['TTL on writes'],
  },
  emit_step_review: {
    note: 'Passed Pair Sum on the first submit; predicted O(n) and wrote O(n).',
    carry: 'Say the loop invariant out loud before you type.',
  },
  emit_envelope_note: {
    slip: 'You divided 50 million by 2.5 million — the month constant — instead of 10^5 for a day.',
    fix: 'Write the anchor next to the period word before dividing: day = 10^5.',
  },
  emit_concept_grade: {
    grade: 'shaky',
    hit: ['delete on write'],
    missed: ['TTL as the safety net', 'stampede on a hot key'],
    modelAnswer: 'I would use cache-aside: read Redis, on a miss read Postgres and set a 60-second TTL; on a write, commit then delete the key.',
    followUp: 'What happens when a popular key expires under 50k reads a second?',
    why: 'Named invalidation but not the TTL bound or the race.',
  },
  emit_concept_lesson: {
    card: 'Eval design is how you know an LLM change is better.\n- A versioned set from real traffic',
    inInterview: 'It comes up whenever a prompt or model changes.',
    failureModes: ['A judge never checked against humans'],
    workedExample: '300 examples, judge agrees with humans 90% on a 50-item audit.',
    drawOn: ['You could draw on the per-call-site model comparison in your practice app.'],
    staffAnswer: 'I would start from real traffic and the failures we already know about.',
  },
  emit_forge_turn: {
    covered: ['situation'],
    nextBeat: 'role',
    pushback: [{ kind: 'i-vs-we', note: 'Said "we decided" — whose call was it?' }],
    draft: {
      title: 'Getting two teams onto one test runner',
      question: 'Tell me about a time you got others to adopt a change you could not mandate.',
      situation: 'Local and CI test runs disagreed across four platforms.',
      task: '',
      action: '',
      result: '',
      complication: '',
      beats: [],
      numbers: ['four platforms'],
      caveats: [],
      unconfirmed: [],
      fits: ['influence without authority'],
    },
    done: false,
    say: 'Whose decision was the single entry point — yours, or the team lead\'s?',
  },
  emit_translations: {
    translations: [
      { id: 'primer:arrays', code: 'i = 0' },
      { id: 'lesson:arrays:1', code: 'total = sum(nums)' },
    ],
  },
};

// A structured-outputs body carries no tool name, so the canned answer is the
// one whose keys the response schema names (all of them, the most of them).
function resultFor(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const name = toolNameOf(body);
  if (name) return TOOL_RESULTS[name] ?? {};
  if (!body.output_config) return undefined;
  const props = Object.keys((schemaOf(body).properties as Record<string, unknown>) ?? {});
  let best: Record<string, unknown> | undefined;
  let bestScore = -1;
  for (const r of Object.values(TOOL_RESULTS)) {
    const keys = Object.keys(r);
    if (!keys.every((k) => props.includes(k))) continue;
    if (keys.length > bestScore) {
      best = r;
      bestScore = keys.length;
    }
  }
  return best ?? {};
}

mocks.create.mockImplementation(async (body: Record<string, unknown>) => {
  const input = resultFor(body);
  if (!input) {
    return {
      model: 'claude-fixture',
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 0 },
      content: [{ type: 'text', text: 'Here is the whole algorithm.' }],
    };
  }
  return fakeReply(body, input);
});

const llm = await import('./llm.service.js');
// The Today routine's debrief lives in its own file; same seam, same fixture.
const debriefLlm = await import('./llm.debrief.js');
// The Recognize drill's optional AI check; same seam, same fixture.
const recognizeLlm = await import('./llm.recognize.js');
// The Listen drill's hint ladder; same seam.
const listenLlm = await import('./llm.listen.js');
const listenExtractLlm = await import('./llm.listen-extract.js');
// Phase F's automatic reviews: card grading and step reviews; same seam.
const reviewLlm = await import('./llm.review.js');
const envelopeLlm = await import('./llm.envelope.js');
// Phase H3's concept-rep grade and AI-systems lesson; same seam.
const conceptLlm = await import('./llm.concept.js');
const forgeLlm = await import('./llm.forge.js');
const RUBRIC = {
  keyPoints: ['Cache-aside with delete-on-write', 'TTL as the safety net', 'Stampede on a hot key'],
  mistake: 'Updating the cache on write with no ordering.',
  example: 'Price service, 50k reads/s, 60 s TTL, DEL on write.',
};
// Every call reaches the usage ledger through ONE hook in llm.client.
const usageEvents: { source: string; role: string }[] = [];
(await import('./llm.client.js')).useUsageRecorder((e) => usageEvents.push({ source: e.source, role: e.role }));

/** Today's notes as the carry-forward entries render them. */
const CARRY = [
  { step: 'Warm-up', note: 'Two cards shaky on caching.', carry: 'Name the invalidation rule first.' },
  { step: 'Problem 1', note: 'Passed with one hint; predicted O(n), wrote O(n^2).', carry: 'Check the inner loop before Submit.' },
];

// -----------------------------------------------------------------------------
// Fixed inputs. Every one of these is a constant on purpose: a body that varies
// between runs cannot be a golden fixture.
// -----------------------------------------------------------------------------
const PROBLEM: ProblemRecord = {
  id: 'fixture-problem',
  language: 'javascript',
  title: 'Pair Sum',
  prompt: 'Find the pair that sums to the target.',
  examples: [{ input: '[1,2,3], 5', output: '[1,2]' }],
  constraints: ['1 <= n <= 1000'],
  difficulty: 'easy',
  topic: 'two-pointer',
  pattern: 'two-pointer',
  starterCode: 'function pairSum(nums, target) {}',
  functionName: 'pairSum',
  sampleTests: [{ name: 's1', args: [[1, 2, 3], 5], expected: [1, 2] }],
  hiddenTests: [{ name: 'h1', args: [[], 0], expected: [] }],
  referenceSolution: 'function pairSum(nums, target) { return []; }',
  canonicalized: true,
  used: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const RESULTS: TestResult[] = [
  { name: 's1', passed: true, timeMs: 3 },
  { name: 'h1', passed: false, expected: '[]', actual: 'null', stderr: 'TypeError: nope', timeMs: 5 },
];

const PREDICTION: Prediction = {
  approach: 'two pointers from both ends',
  predTime: 'O(n)',
  predSpace: 'O(1)',
  confidence: 4,
};

const PRIMER: Primer = {
  pattern: 'two-pointer',
  recognitionCues: ['sorted input', 'pair sums'],
  template: 'let lo = 0, hi = n - 1;',
  pitfalls: ['moving both pointers at once'],
  example: { title: 'Two Sum II', insight: 'Sortedness makes the scan monotone.' },
};

const OUTLINE_ITEM: TrackOutlineItem = {
  seq: 3,
  kind: 'template',
  title: 'The invariant',
  brief: 'What the two pointers maintain, and why it holds.',
};

const HISTORY: ChatTurn[] = [
  { role: 'user', content: 'Why is mine O(n^2)?' },
  { role: 'assistant', content: 'Because the inner scan restarts.' },
  { role: 'user', content: '   ' },
];

const USER_CODE = 'function pairSum(nums, target) { return null; }';

/** Run one call site with the fake transport and hand back the body it sent. */
async function capture(run: () => Promise<unknown>): Promise<unknown> {
  mocks.create.mockClear();
  await run();
  expect(mocks.create).toHaveBeenCalledTimes(1);
  return mocks.create.mock.calls[0][0];
}

// -----------------------------------------------------------------------------
// The eleven call sites. `generateProblem` appears twice: once plain, once with
// every steering option set, because the options are the only part of a body
// that is assembled rather than constant.
// -----------------------------------------------------------------------------
const CAPTURED: Record<string, unknown> = {
  'generateProblem javascript/arrays/easy': await capture(() =>
    llm.generateProblem('javascript', 'arrays', 'easy')
  ),
  'generateProblem go/binary-search/expert +opts': await capture(() =>
    llm.generateProblem('go', 'binary-search', 'expert', {
      variationOf: { title: 'Old One', pattern: 'binary-search', prompt: 'The old statement.' },
      avoidTitles: ['Old One', 'Older One'],
      noveltyHint: 'Introduce this pattern gently.',
    })
  ),
  coach: await capture(() => llm.coach(PROBLEM, USER_CODE, RESULTS, PREDICTION)),
  // An EMPTY carry must be byte-identical to `coach` above (asserted below).
  'coach +carry': await capture(() => llm.coach(PROBLEM, USER_CODE, RESULTS, PREDICTION, CARRY)),
  hint: await capture(() => llm.hint(PROBLEM, USER_CODE, 2)),
  planSession: await capture(() =>
    llm.planSession([
      {
        topic: 'arrays',
        attempted: 4,
        solved: 3,
        tier: 'easy',
        towardNext: 2,
        tierRequirement: 3,
        nextTier: 'medium',
        currentDifficulty: 'medium',
        due: true,
        weak: false,
      },
    ])
  ),
  askFollowup: await capture(() =>
    llm.askFollowup(PROBLEM, USER_CODE, 'Why does the invariant hold?', HISTORY, RESULTS)
  ),
  generatePrimer: await capture(() => llm.generatePrimer('two-pointer')),
  generateTrackOutline: await capture(() => llm.generateTrackOutline('two-pointer')),
  generateLessonBody: await capture(() =>
    llm.generateLessonBody('two-pointer', OUTLINE_ITEM, PRIMER)
  ),
  generateMistakeLesson: await capture(() =>
    llm.generateMistakeLesson('off-by-one', 'arrays', 7, {
      problemTitle: 'Pair Sum',
      prompt: 'Find the pair that sums to the target.',
    })
  ),
  generateWalkthroughLesson: await capture(() => llm.generateWalkthroughLesson(PROBLEM, 4)),
  translateSnippets: await capture(() =>
    llm.translateSnippets(
      [
        { id: 'primer:arrays', code: 'let i = 0;' },
        { id: 'lesson:arrays:1', code: 'const total = nums.reduce((a, b) => a + b, 0);' },
      ],
      'javascript',
      'python'
    )
  ),
  runDebrief: await capture(() =>
    debriefLlm.runDebrief({
      date: '2026-10-21',
      attempts: [
        {
          title: 'Pair Sum',
          pattern: 'two-pointer',
          difficulty: 'easy',
          solved: true,
          hints: 0,
          testsPassed: 10,
          testsTotal: 10,
          review: false,
          predicted: { time: 'O(n)', space: 'O(1)', confidence: 4 },
          mistakeTags: ['off-by-one'],
        },
      ],
      mock: { kind: 'system-design', verdict: 'at', summary: 'Solid on scale.', gaps: ['Shard keys?'] },
      skipped: ['Problem 2'],
      cards: { reviewed: 3, got: 2, shaky: 1, missed: 0 },
      week: { activeDays: 4, attempts: 12, solved: 9, firstSubmitPassPct: 61, topMistakes: ['off-by-one'] },
    })
  ),
  runRecognizeCheck: await capture(() =>
    recognizeLlm.runRecognizeCheck({
      problem: PROBLEM,
      picked: 'two-pointer',
      approach: 'Two pointers from both ends; move the smaller side. O(n) time, O(1) space.',
    })
  ),
  runListenHint: await capture(() =>
    listenLlm.runListenHint({
      level: 2,
      transcript: 'Given a string s, find the length of the longest substring without repeating characters.',
      languageName: 'JavaScript',
      fence: 'javascript',
    })
  ),
  'runListenHint +thinking': await capture(() =>
    listenLlm.runListenHint({
      level: 5,
      transcript: 'Given a string s, find the length of the longest substring without repeating characters.',
      thinking: 'um I would check every substring and see if it has duplicates',
      pick: 'two-pointer',
      prior: ['What does the brute force recompute?', 'Look at "without repeating".'],
      languageName: 'Python',
      fence: 'python',
    })
  ),
  'runListenHint +variants': await capture(() =>
    listenLlm.runListenHint({
      level: 2,
      transcript: 'Given a list of intervals, merge all overlapping intervals.',
      variants: ['What if the input is already sorted?', 'Now do it in place.'],
      languageName: 'JavaScript',
      fence: 'javascript',
    })
  ),
  runListenExtract: await capture(() =>
    listenExtractLlm.runListenExtract({
      transcript:
        'ok hi can you hear me cool so uh first one is two sum given an array and a target return the indices that add up, then the next one merge intervals, um, what if the input is already sorted',
      cards: [],
    })
  ),
  'runListenExtract +cards': await capture(() =>
    listenExtractLlm.runListenExtract({
      transcript: 'and now what if you can only use constant extra space',
      cards: [{ id: 'c1', title: 'Two Sum', statement: 'Given an array of integers and a target, return the indices of two numbers that add up to the target.' }],
    })
  ),
  'runDebrief +carry': await capture(() =>
    debriefLlm.runDebrief({
      date: '2026-10-21',
      attempts: [],
      mock: null,
      skipped: [],
      cards: { reviewed: 2, got: 0, shaky: 2, missed: 0 },
      week: { activeDays: 1, attempts: 1, solved: 1, firstSubmitPassPct: null, topMistakes: [] },
      stepNotes: CARRY,
    })
  ),
  runCardCheck: await capture(() =>
    reviewLlm.runCardCheck({
      question: 'How do you keep a read-through cache consistent with the database?',
      reference: 'Invalidate (or update) the cache entry on every write, with a TTL as the safety net; read-through fills misses.',
      summary: 'Did not mention invalidation on writes.',
      answer: 'um so basically you put a cache in front of the database and uh reads go there first and if it misses you load it',
    })
  ),
  runStepReview: await capture(() =>
    reviewLlm.runStepReview({
      step: 'Problem 1',
      next: 'Problem 2 (another adaptive algorithm problem)',
      digest: ['"Pair Sum" (two-pointer, easy): PASSED after 1 submit, 0 hints, last run 10/10 tests', 'Predicted O(n) time / O(1) space'],
      earlier: [CARRY[0]],
    })
  ),
  runEnvelopeNote: await capture(() =>
    envelopeLlm.runEnvelopeNote({
      question: 'Say your service handles 50 million requests a day. Roughly how many is that per second?',
      answer: '≈ 500 per second (exactly 579 per second)',
      split: ['50 million requests = 5 × 10⁷; a day ≈ 10⁵ seconds = 10⁵', '5 ÷ 1 = 5', '10⁷ ÷ 10⁵ → 7 − 5 = 2 → 10²', '5 × 10² = 500 per second'],
      given: '20',
      verdict: 'Off by 10¹, too low.',
      cause: 'Looks like the month constant (2.5 × 10⁶ s) was used where a day (10⁵ s) belongs.',
      working: '50M / 2.5M = 20',
    })
  ),
  runConceptGrade: await capture(() =>
    conceptLlm.runConceptGrade({
      label: 'caching / invalidation',
      question: 'Walk me through how you would keep a cache consistent with the database when writes are frequent.',
      rubric: RUBRIC,
      primed: false,
      answer: 'so um basically you read from the cache and if it misses you go to the database and on writes you delete the key',
    })
  ),
  generateConceptLesson: await capture(() =>
    conceptLlm.generateConceptLesson({
      label: 'eval design',
      question: 'How would you know whether a prompt change made your LLM feature better or worse before you ship it?',
      rubric: RUBRIC,
    })
  ),
  // Role prep (Serverless & AWS / Senior React tracks): same tools, the role-audience system.
  'runConceptGrade +role': await capture(() =>
    conceptLlm.runConceptGrade({
      track: 'serverless',
      label: 'SQS delivery semantics',
      question: 'A Lambda consumes an SQS queue. Walk me through what happens when processing fails halfway.',
      rubric: RUBRIC,
      primed: false,
      answer: 'the message goes back on the queue after the visibility timeout and eventually the dead letter queue',
    })
  ),
  'generateConceptLesson +role': await capture(() =>
    conceptLlm.generateConceptLesson({
      track: 'react',
      label: 'React re-render causes',
      question: 'A list of 500 rows re-renders on every keystroke in a search box. Why, and what do you do about it?',
      rubric: RUBRIC,
    })
  ),
  runForgeTurn: await capture(() =>
    forgeLlm.runForgeTurn({
      competency: 'influence-without-authority',
      seed: '',
      seedConfirmed: '',
      knownFacts: 'CONFIRMED FACTS ABOUT THE CANDIDATE: (fixture)',
      turns: [
        { role: 'coach', content: 'Start with the situation: where were you, what was going on?' },
        { role: 'you', content: 'so um we had test runs on four platforms and local never matched CI and we decided to fix it' },
      ],
      answers: 1,
      maxTurns: 12,
    })
  ),
};

if (UPDATE) {
  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(FIXTURE, `${JSON.stringify(CAPTURED, null, 2)}\n`);
}

const GOLDEN = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;

// =============================================================================
describe('the request body of every LLM call site', () => {
  it('covers all sixteen call sites', () => {
    // Nineteen entries, sixteen sites: generateProblem is captured twice, and
    // coach and runDebrief each once more WITH Phase F carry notes. The twelfth
    // site is the Today debrief (llm.debrief.ts), the thirteenth the Recognize
    // AI check (llm.recognize.ts), the fourteenth and fifteenth Phase F's card
    // grading and step review (llm.review.ts), the sixteenth Phase G's
    // Envelope miss note (llm.envelope.ts). A seventeenth site belongs here
    // before it ships.
    // Phase H3 adds the eighteenth and nineteenth: the concept-rep grade and
    // the AI-systems lesson (llm.concept.ts). Phase H4 the twentieth: the
    // story-forge coach turn (llm.forge.ts). The Listen hint ladder
    // (llm.listen.ts) adds two captures of one site: level 2 bare, and level
    // 5 with thinking, a pick and prior hints — same system and tools — and a
    // third WITH follow-up variants (only the user message grows). The Listen
    // extraction (llm.listen-extract.ts) is the twenty-second site, captured
    // with no cards and with one.
    // Role prep adds two captures of the concept sites (grade, lesson) with
    // the role-audience system: 29.
    expect(Object.keys(CAPTURED)).toHaveLength(29);
    expect(Object.keys(GOLDEN)).toEqual(Object.keys(CAPTURED));
  });

  it('role-prep concept calls change only the audience: same tools, a different system', () => {
    for (const site of ['runConceptGrade', 'generateConceptLesson']) {
      const ai = CAPTURED[site] as { system: unknown; tools: unknown };
      const role = CAPTURED[`${site} +role`] as typeof ai;
      expect(JSON.stringify(role.tools)).toBe(JSON.stringify(ai.tools));
      const sys = JSON.stringify(role.system);
      expect(sys).not.toBe(JSON.stringify(ai.system));
      expect(sys).toMatch(/Senior Fullstack Engineer interview/);
      expect(sys).not.toMatch(/Staff/);
    }
  });

  it('Listen variants only APPEND to the hint message: system and tools are the bare capture\'s', () => {
    const bare = CAPTURED.runListenHint as { system: unknown; tools: unknown };
    const v = CAPTURED['runListenHint +variants'] as { system: unknown; tools: unknown; messages: { content: string }[] };
    expect(JSON.stringify(v.system)).toBe(JSON.stringify(bare.system));
    expect(JSON.stringify(v.tools)).toBe(JSON.stringify(bare.tools));
    expect(v.messages[0].content).toMatch(/2\. Now do it in place\. \(current\)/);
  });

  it('carry notes only APPEND to the user message: system, tools and the prefix are untouched', () => {
    const plain = CAPTURED.coach as { system: unknown; tools: unknown; messages: { content: string }[] };
    const carried = CAPTURED['coach +carry'] as typeof plain;
    expect(JSON.stringify(carried.system)).toBe(JSON.stringify(plain.system));
    expect(JSON.stringify(carried.tools)).toBe(JSON.stringify(plain.tools));
    const a = plain.messages[0].content;
    const b = carried.messages[0].content;
    expect(b.startsWith(a)).toBe(true);
    expect(b.slice(a.length)).toMatch(/^\n\nEARLIER TODAY[\s\S]*Check the inner loop before Submit\.$/);
  });

  it('every call reached the usage recorder exactly once, named by its tool', () => {
    // 29 captures + nothing else: the ledger sees each call once.
    expect(usageEvents).toHaveLength(29);
    expect(usageEvents.filter((e) => e.source === 'emit_listen_hint')).toEqual([
      { source: 'emit_listen_hint', role: 'small' },
      { source: 'emit_listen_hint', role: 'small' },
      { source: 'emit_listen_hint', role: 'small' },
    ]);
    expect(usageEvents.filter((e) => e.source === 'emit_listen_extract')).toEqual([
      { source: 'emit_listen_extract', role: 'small' },
      { source: 'emit_listen_extract', role: 'small' },
    ]);
    expect(usageEvents.filter((e) => e.source === 'emit_forge_turn')).toEqual([{ source: 'emit_forge_turn', role: 'workhorse' }]);
    expect(usageEvents.filter((e) => e.source === 'emit_concept_grade')).toEqual([
      { source: 'emit_concept_grade', role: 'workhorse' },
      { source: 'emit_concept_grade', role: 'workhorse' },
    ]);
    expect(usageEvents.filter((e) => e.source === 'emit_envelope_note')).toEqual([{ source: 'emit_envelope_note', role: 'small' }]);
    expect(usageEvents.filter((e) => e.source === 'emit_card_grade')).toEqual([{ source: 'emit_card_grade', role: 'small' }]);
    expect(usageEvents.filter((e) => e.source === 'emit_step_review')).toEqual([{ source: 'emit_step_review', role: 'small' }]);
    expect(usageEvents.filter((e) => e.source === 'text')).toHaveLength(1); // the tutor chat
  });

  for (const name of Object.keys(CAPTURED)) {
    it(`${name} — serializes identically to the golden capture`, () => {
      // JSON.stringify, not toEqual: object key ORDER is the property under
      // test, and a structural comparison cannot see it.
      expect(JSON.stringify(CAPTURED[name], null, 2)).toBe(
        JSON.stringify(GOLDEN[name], null, 2)
      );
    });
  }

  it('puts tools in front of system, which is what the prompt cache keys on', () => {
    const body = CAPTURED['generateProblem javascript/arrays/easy'] as Record<string, unknown>;
    expect(Object.keys(body)).toEqual([
      'model',
      'max_tokens',
      'thinking',
      'system',
      'tools',
      'tool_choice',
      'messages',
    ]);
  });

  it('still marks the system prompt ephemeral on every call', () => {
    for (const [name, body] of Object.entries(CAPTURED)) {
      const system = (body as { system?: unknown[] }).system;
      expect(system, name).toEqual([
        expect.objectContaining({ type: 'text', cache_control: { type: 'ephemeral' } }),
      ]);
    }
  });
});
