// =============================================================================
// llm.listen-extract — problems out of a messy Listen transcript
// =============================================================================
// Same contract as llm.listen.ts (llm.structural.test.ts holds this file to
// it): a prompt and a schema in, a coerced answer out, nothing about who
// answers.
//
//   runListenExtract   ONLY on a user action ("Extract problems" on /listen)
//                      or the topic watch the user switched on with the live
//                      coach (guarded + capped, shared/listen-extract.ts).
//                      role `small`, thinking OFF, forced tool
//                      `emit_listen_extract`. Never prefetched.
//
// The call only CLEANS: chatter out, the problem statement(s) in plain words,
// follow-up constraints attributed to a card. It must not name a pattern or
// hint at a solution; the prompt says so and the service runs every string
// through the shared leak gate as the backstop.
//
// The SYSTEM text is constant (prompt-cache byte stability); the cards and the
// transcript go in the user message.

import { MAX_EXTRACT_TRANSCRIPT, MAX_FOLLOW_UPS, MAX_PROBLEMS, type ExtractCardRef } from '../../shared/listen-extract.js';
import { structured } from './llm.client.js';
import { cutToolCallFraming, type CallMeta, type ToolSpec } from './llm.types.js';

export const LISTEN_EXTRACT_SYSTEM = `You clean up speech-to-text transcripts for an algorithm-interview PRACTICE tool. The transcript may contain small talk, an interviewer and a candidate talking over each other, a video's narration, filler words and garbled words. Your only job is to pull out the coding problem statements and any follow-up constraints, written cleanly.

Rules:
- A problem is a request to design or solve something algorithmic (an input, what to compute or return, constraints, examples). Greetings, small talk, the candidate thinking aloud and meta talk ("let's move on") are not problems.
- Write each problem's statement as a short, clean task in plain words: input, output, constraints and any example given. Fix obvious speech-to-text errors. Do NOT add anything that was not said.
- NEVER name an algorithm, technique, pattern or data structure that the speaker did not explicitly require as part of the task, and never hint at how to solve it (no "use a hash map", no "this is a sliding-window problem", no complexity targets unless stated as a constraint). If the speaker said one, leave it out.
- title: 2-5 words naming the task (e.g. "Two Sum", "Merge Intervals"), never a technique.
- A follow-up ("what if the input is sorted?", "can you do it in O(1) space?") is a new constraint on a problem, not a new problem. Attribute it with card: the id of an existing card it refers to (listed in the message, e.g. "c1"), or "P1", "P2"… for a problem you extracted from THIS transcript (in your problems order).
- Do not repeat a problem that is already an existing card; only report follow-ups to it.
- outcome: "found" when you return at least one problem or follow-up, "no_problem" otherwise (then both lists are empty).
- note: one short line about anything unclear, or "".

Call emit_listen_extract exactly once.`;

// Strict (exactSchema): all required, no extras, nested objects closed too. The
// free text, note, is last — the leak sink (see ToolSpec.leakSink).
export const EMIT_LISTEN_EXTRACT_TOOL: ToolSpec = {
  name: 'emit_listen_extract',
  description: 'Emit the clean problem statements and follow-up constraints found in the transcript.',
  exactSchema: true,
  leakSink: 'note',
  schema: {
    type: 'object',
    properties: {
      outcome: { type: 'string', enum: ['found', 'no_problem'] },
      problems: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '2-5 words, the task, never a technique.' },
            statement: { type: 'string', description: 'The clean problem statement.' },
          },
          required: ['title', 'statement'],
          additionalProperties: false,
        },
      },
      followUps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            card: { type: 'string', description: 'An existing card id (c1…) or P1… for a problem in this list.' },
            constraint: { type: 'string', description: 'The follow-up constraint as a short question or statement.' },
          },
          required: ['card', 'constraint'],
          additionalProperties: false,
        },
      },
      note: { type: 'string', description: 'One short line about anything unclear, or empty.' },
    },
    required: ['outcome', 'problems', 'followUps', 'note'],
    additionalProperties: false,
  },
};

export interface ListenExtractInput {
  transcript: string;
  cards: ExtractCardRef[];
}

/** The message as the model reads it. Pure; exported for tests and the fixture. */
export function renderListenExtractInput(i: ListenExtractInput): string {
  const cards = i.cards.slice(-8);
  const lines = ['Existing cards:'];
  if (!cards.length) lines.push('(none)');
  for (const c of cards) {
    const title = c.title.trim() || '(untitled)';
    lines.push(`- ${c.id}: ${title}: ${c.statement.trim().replace(/\s+/g, ' ').slice(0, 400)}`);
  }
  lines.push('', 'Transcript (speech-to-text, may be garbled):', i.transcript.trim().slice(0, MAX_EXTRACT_TRANSCRIPT) || '(empty)');
  return lines.join('\n');
}

export interface RawExtracted {
  outcome: 'found' | 'no_problem';
  problems: { title: string; statement: string }[];
  followUps: { card: string; constraint: string }[];
}

const s = (x: unknown, max: number) => (typeof x === 'string' ? cutToolCallFraming(x).trim().slice(0, max) : '');

/** Whatever the model sent → a well-formed (not yet leak-gated) result. Never throws. */
export function coerceListenExtract(raw: unknown): RawExtracted {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const problems = (Array.isArray(o.problems) ? o.problems : [])
    .map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>) : {}))
    .map((p) => ({ title: s(p.title, 120), statement: s(p.statement, 3000) }))
    .filter((p) => p.statement)
    .slice(0, MAX_PROBLEMS);
  const followUps = (Array.isArray(o.followUps) ? o.followUps : [])
    .map((f) => (f && typeof f === 'object' ? (f as Record<string, unknown>) : {}))
    .map((f) => ({ card: s(f.card, 20), constraint: s(f.constraint, 300) }))
    .filter((f) => f.constraint)
    .slice(0, MAX_FOLLOW_UPS);
  const outcome = problems.length || followUps.length ? 'found' : 'no_problem';
  return { outcome, problems, followUps };
}

export async function runListenExtract(input: ListenExtractInput): Promise<{ result: RawExtracted; meta: CallMeta }> {
  const call = await structured({
    role: 'small',
    // A few clean statements, never code. 900 covers four problems.
    maxTokens: 900,
    // Off: cleaning a transcript is a read, not a puzzle.
    thinking: 'off',
    system: LISTEN_EXTRACT_SYSTEM,
    tool: EMIT_LISTEN_EXTRACT_TOOL,
    messages: [{ role: 'user', content: renderListenExtractInput(input) }],
  });
  return { result: coerceListenExtract(call.input), meta: call.meta };
}
