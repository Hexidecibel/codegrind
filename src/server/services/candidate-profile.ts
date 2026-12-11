// =============================================================================
// candidate-profile — what the prompts may know about THIS install's candidate
// =============================================================================
// Personal background (experience, honest gaps, confirmed facts about past
// projects) is the user's own data, so it never lives in the code. It is read
// once, at module load, from a local JSON file:
//
//   $CODEGRIND_CANDIDATE_PROFILE, else $DATA_DIR/candidate-profile.json
//
// DATA_DIR is gitignored. No file → the neutral profile: every prompt that
// would carry a candidate section says nothing is known and asks the model not
// to assume anything. Read synchronously because the system prompts that use it
// are module-level constants (byte-stable, so the cached prefix is shared).
//
// Shape (every field optional):
//   {
//     "systemDesignNotes": "free text after the framework in the SD interviewer's card",
//     "knownFacts": ["one confirmed fact per line, for the story forge and deep-dive grader"],
//     "ownWork": ["one project per line, for the AI-systems lessons' drawOn"],
//     "familiarSystems": ["system-design prompt ids the candidate has built (the warm-up pool)"],
//     "deepDiveSeeds": [{                       project deep-dive prep (the start card's "Prep seeds")
//       "id": "slug", "title": "short name", "line": "the resume-style line the interviewer gets",
//       "threads": ["a follow-up the interviewer should pull on (a question, never a fact)"],
//       "facts": ["a confirmed fact, for the grader only"]
//     }]
//   }
//
// A test run never reads the default file (process.env.VITEST): the suite and
// the golden fixtures must see the neutral profile on every machine.

import fs from 'node:fs';
import path from 'node:path';

/** A project the candidate is preparing to be drilled on (the interviewer sees line + threads; the grader also the facts). */
export interface DeepDiveSeed {
  id: string;
  title: string;
  line: string;
  threads: string[];
  facts: string[];
}

export interface CandidateProfile {
  systemDesignNotes: string;
  knownFacts: string[];
  ownWork: string[];
  familiarSystems: string[];
  deepDiveSeeds: DeepDiveSeed[];
}

export const EMPTY_PROFILE: CandidateProfile = Object.freeze({
  systemDesignNotes: '',
  knownFacts: [],
  ownWork: [],
  familiarSystems: [],
  deepDiveSeeds: [],
});

/** Where the profile is read from; null when nothing should be read. */
export function candidateProfilePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.CODEGRIND_CANDIDATE_PROFILE?.trim();
  if (explicit) return path.resolve(explicit);
  if (env.VITEST) return null;
  return path.resolve(env.DATA_DIR || './data', 'candidate-profile.json');
}

const lines = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Seeds with an id, a title and a line; the rest dropped. Ids are unique (first wins). */
function seeds(v: unknown): DeepDiveSeed[] {
  if (!Array.isArray(v)) return [];
  const out: DeepDiveSeed[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const o = x as Record<string, unknown>;
    const id = str(o.id, 60);
    const title = str(o.title, 80);
    const line = str(o.line, 300);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !title || !line || out.some((s) => s.id === id)) continue;
    out.push({ id, title, line, threads: lines(o.threads), facts: lines(o.facts) });
  }
  return out;
}

/** Whatever the file held → a CandidateProfile. Pure, never throws. */
export function parseCandidateProfile(raw: unknown): CandidateProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_PROFILE;
  const r = raw as Record<string, unknown>;
  return {
    systemDesignNotes: typeof r.systemDesignNotes === 'string' ? r.systemDesignNotes.trim() : '',
    knownFacts: lines(r.knownFacts),
    ownWork: lines(r.ownWork),
    familiarSystems: lines(r.familiarSystems),
    deepDiveSeeds: seeds(r.deepDiveSeeds),
  };
}

/** Read the profile. A missing file is the normal case; a broken one warns and falls back. Never throws. */
export function loadCandidateProfile(env: NodeJS.ProcessEnv = process.env): CandidateProfile {
  const file = candidateProfilePath(env);
  if (!file) return EMPTY_PROFILE;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return EMPTY_PROFILE;
  }
  try {
    return parseCandidateProfile(JSON.parse(text));
  } catch (err) {
    console.warn(`[candidate-profile] ignoring ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return EMPTY_PROFILE;
  }
}

/** This process's profile, read once. */
export const CANDIDATE_PROFILE: CandidateProfile = loadCandidateProfile();
