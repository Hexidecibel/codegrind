// =============================================================================
// sd — the system-design vocabulary, shared by the server and the client
// =============================================================================
// The mock interviewer, the grader, the stage chips on the Mock page and (from
// Phase 2) the knowledge state all speak in these words, so they are CLOSED
// lists declared once. A model that answers with a stage or a concept outside
// them is coerced, never stored verbatim — an open vocabulary would turn the
// Phase 2 "known / shaky / next" fold into a tally of near-duplicate strings.
//
// Deliberately NOT `TOPICS`. That is the 18-topic algorithm curriculum with a
// prerequisite graph and a tier ladder; system design has neither, and folding
// these into it would hand the scheduler topics it can never serve a problem for.

/**
 * The stages of a system-design interview, in the order an interviewer expects
 * them. The order is used: a jump forward past an uncovered stage is a SKIP, and
 * the server says so to both the interviewer and the grader (mock.state.ts).
 */
export const SD_STAGES = [
  'requirements',
  'capacity',
  'api',
  'data-model',
  'high-level',
  'deep-dive',
  'tradeoffs',
] as const;
export type SdStage = (typeof SD_STAGES)[number];

export const SD_STAGE_META: Readonly<Record<SdStage, { label: string; goal: string }>> = {
  requirements: {
    label: 'Requirements',
    goal: 'Who uses it and how, what it does, and which failure is worst — ranked, not listed.',
  },
  capacity: {
    label: 'Capacity',
    goal: 'How much: users, requests per second, data volume, growth — rough numbers that drive choices.',
  },
  api: {
    label: 'API',
    goal: 'The three or four main operations as calls, with the awkward parameters named.',
  },
  'data-model': {
    label: 'Data model',
    goal: 'The central record, its keys and access patterns, and where it lives.',
  },
  'high-level': {
    label: 'High-level design',
    goal: 'Boxes and arrows that serve the requirements, said out loud in one pass.',
  },
  'deep-dive': {
    label: 'Deep dive',
    goal: 'Two or three parts taken all the way down, including how they fail.',
  },
  tradeoffs: {
    label: 'Trade-offs',
    goal: 'What was chosen over what and why, what was deliberately not built, how it is operated.',
  },
};

export function isSdStage(x: unknown): x is SdStage {
  return typeof x === 'string' && (SD_STAGES as readonly string[]).includes(x);
}

/**
 * The concepts a mock can observe. ~40, closed, and named as the thing a
 * candidate either does or does not bring up — so an observation reads as
 * "nailed idempotency", "missing failure-ranking".
 */
export const SD_CONCEPTS = [
  'clarifying-questions',
  'users-and-access-patterns',
  'read-write-ratio',
  'scale-estimation',
  'freshness',
  'correctness-authority',
  'failure-ranking',
  'conflict-resolution',
  'availability',
  'consistency',
  'latency',
  'durability',
  'access-control',
  'existing-systems',
  'api-design',
  'idempotency',
  'pagination',
  'data-modeling',
  'partitioning-sharding',
  'replication',
  'caching-invalidation',
  'queues-events',
  'backpressure',
  'rate-limiting',
  'search-indexing',
  'multi-tenancy',
  'offline-sync',
  'hot-spots',
  'observability',
  'deploy-rollback',
  'migration-strategy',
  'cost',
  // Phase H3: AI / LLM systems. Named, like the rest, as the move a candidate
  // makes or does not make in an AI system-design round.
  'eval-design',
  'cost-per-request',
  'latency-budget',
  'retrieval-quality',
  'prompt-injection',
  'model-routing',
  'inference-serving',
  'embeddings-search',
  'agent-tool-use',
  // Role prep: AWS serverless (Lambda, SQS/SNS, DynamoDB, Cognito, API Gateway)
  // and healthcare basics. 'multi-tenancy' (above) is in this track too.
  'node-event-loop',
  'lambda-node',
  'sqs-delivery',
  'sqs-partial-batch',
  'idempotent-consumers',
  'dynamodb-modeling',
  'dynamodb-ops',
  'cognito-auth',
  'api-gateway',
  'fan-out-events',
  'hipaa-basics',
  // Role prep: senior React and the review/mentoring part of a senior role.
  'react-rerenders',
  'react-memoization',
  'server-client-state',
  'error-boundaries',
  'code-review-mentoring',
] as const;

/** The AI / LLM concepts (Phase H3) — the "AI systems" track and its gate. */
export const AI_SD_CONCEPTS = [
  'retrieval-quality',
  'eval-design',
  'cost-per-request',
  'latency-budget',
  'model-routing',
  'prompt-injection',
  'embeddings-search',
  'inference-serving',
  'agent-tool-use',
] as const satisfies readonly SdConcept[];
export type AiSdConcept = (typeof AI_SD_CONCEPTS)[number];

export function isAiSdConcept(x: unknown): x is AiSdConcept {
  return typeof x === 'string' && (AI_SD_CONCEPTS as readonly string[]).includes(x);
}

/**
 * The "Serverless & AWS" track (role prep: a senior fullstack role on React +
 * Node on AWS serverless), in learning order. Gated like the AI track: the
 * serverless system-design prompts enter the random mock pick once
 * SERVERLESS_UNLOCK_KNOWN of these are known (shared/concepts).
 */
export const SERVERLESS_SD_CONCEPTS = [
  'node-event-loop',
  'lambda-node',
  'sqs-delivery',
  'sqs-partial-batch',
  'idempotent-consumers',
  'dynamodb-modeling',
  'dynamodb-ops',
  'cognito-auth',
  'api-gateway',
  'fan-out-events',
  'multi-tenancy',
  'hipaa-basics',
] as const satisfies readonly SdConcept[];
export type ServerlessSdConcept = (typeof SERVERLESS_SD_CONCEPTS)[number];

export function isServerlessSdConcept(x: unknown): x is ServerlessSdConcept {
  return typeof x === 'string' && (SERVERLESS_SD_CONCEPTS as readonly string[]).includes(x);
}

/** The short "Senior React" track (no prompt gate), in learning order. */
export const REACT_CONCEPTS = [
  'react-rerenders',
  'react-memoization',
  'server-client-state',
  'error-boundaries',
  'code-review-mentoring',
] as const satisfies readonly SdConcept[];
export type ReactConcept = (typeof REACT_CONCEPTS)[number];

export function isReactConcept(x: unknown): x is ReactConcept {
  return typeof x === 'string' && (REACT_CONCEPTS as readonly string[]).includes(x);
}
export type SdConcept = (typeof SD_CONCEPTS)[number];

export function isSdConcept(x: unknown): x is SdConcept {
  return typeof x === 'string' && (SD_CONCEPTS as readonly string[]).includes(x);
}

/** Human label for a concept id: `caching-invalidation` → `caching / invalidation`. */
export function conceptLabel(c: SdConcept): string {
  return CONCEPT_LABELS[c] ?? c.replace(/-/g, ' ');
}

const CONCEPT_LABELS: Partial<Record<SdConcept, string>> = {
  'users-and-access-patterns': 'users and access patterns',
  'read-write-ratio': 'read/write ratio',
  'correctness-authority': 'correctness / source of truth',
  'partitioning-sharding': 'partitioning / sharding',
  'caching-invalidation': 'caching / invalidation',
  'queues-events': 'queues and events',
  'deploy-rollback': 'deploy and rollback',
  'api-design': 'API design',
  'eval-design': 'eval design',
  'cost-per-request': 'cost per request',
  'latency-budget': 'latency budget',
  'retrieval-quality': 'retrieval quality (RAG)',
  'prompt-injection': 'prompt injection / guardrails',
  'model-routing': 'model routing / gateways',
  'inference-serving': 'inference serving (batching, KV cache)',
  'embeddings-search': 'embeddings / semantic search',
  'agent-tool-use': 'agents and tool use',
  'multi-tenancy': 'multi-tenant isolation',
  'node-event-loop': 'Node event loop and async errors',
  'lambda-node': 'Node on Lambda (cold starts, reuse, bundling)',
  'sqs-delivery': 'SQS delivery (FIFO, visibility timeout, DLQ)',
  'sqs-partial-batch': 'Lambda + SQS partial batch failures',
  'idempotent-consumers': 'idempotent consumers (keys, conditional writes)',
  'dynamodb-modeling': 'DynamoDB modeling (keys, GSIs, single table)',
  'dynamodb-ops': 'DynamoDB conditional writes, TTL, streams',
  'cognito-auth': 'Cognito and API Gateway authorizers',
  'api-gateway': 'API Gateway (HTTP vs REST, throttling)',
  'fan-out-events': 'SNS fan-out / EventBridge',
  'hipaa-basics': 'HIPAA basics (PHI, BAA, audit)',
  'react-rerenders': 'React re-renders',
  'react-memoization': 'React memoization trade-offs',
  'server-client-state': 'server vs client state',
  'error-boundaries': 'React error boundaries',
  'code-review-mentoring': "reviewing a junior's PR",
};

/**
 * The level a mock is graded against. Staff is the default because it is the
 * level the user is interviewing for; the others are there to answer "would
 * this have passed one level down / up".
 */
export const MOCK_LEVELS = ['senior', 'staff', 'principal'] as const;
export type MockLevel = (typeof MOCK_LEVELS)[number];
export const DEFAULT_MOCK_LEVEL: MockLevel = 'staff';

export const MOCK_LEVEL_LABEL: Readonly<Record<MockLevel, string>> = {
  senior: 'Senior',
  staff: 'Staff',
  principal: 'Principal',
};

export function isMockLevel(x: unknown): x is MockLevel {
  return typeof x === 'string' && (MOCK_LEVELS as readonly string[]).includes(x);
}

/** What the interviewer is doing on a turn. Chosen by the model, coerced here. */
export const INTERVIEWER_MODES = ['interview', 'nudge', 'offer_teach', 'teach', 'wrap_up'] as const;
export type InterviewerMode = (typeof INTERVIEWER_MODES)[number];

/** One observation's verdict. `taught` is never emitted by the interviewer — Phase 2 writes it. */
export const CONCEPT_SIGNALS = ['nailed', 'weak', 'missing'] as const;
export type ConceptSignal = (typeof CONCEPT_SIGNALS)[number];

/**
 * What kind of gap a mock exposed. The distinction drives both the grade and
 * the drills:
 *
 *   fact   domain knowledge you either have or look up — 301 vs 302, seconds
 *          in a month, base62. CHEAP TO FIX: one flash card closes it, and a
 *          missing fact weighs far less in a Staff loop than missing judgement,
 *          especially when the candidate reasons about the trade-off anyway.
 *   skill  a reasoning move — ranking failures, doing the estimate, committing
 *          to a trade-off. THE PRACTICE AREA: it only closes with reps.
 */
export const GAP_TYPES = ['fact', 'skill'] as const;
export type GapType = (typeof GAP_TYPES)[number];

export function isGapType(x: unknown): x is GapType {
  return typeof x === 'string' && (GAP_TYPES as readonly string[]).includes(x);
}
