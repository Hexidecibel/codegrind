// =============================================================================
// pick-prefs.service — the player's pick prefs, read and written (server side)
// =============================================================================
// The pure rules live in shared/pick-prefs.ts; this adds the DB reads behind the
// pattern screen ("Ready to grind this one?", first-try history).

import { TOPICS, type Topic } from '../../shared/types.js';
import type { PickPrefsInfo } from '../../shared/types.js';
import type { Language } from '../../shared/languages.js';
import {
  describePickPrefs,
  learningTopics,
  mergePickPrefs,
  readyToGraduate,
  suggestNextToLearn,
  validateMergedPickPrefs,
  validatePickPrefs,
  type PickPrefs,
} from '../../shared/pick-prefs.js';
import {
  getActiveLanguage,
  getLearningFirstTries,
  getPickPrefs,
  getTopicHistory,
  hasSavedPickPrefs,
  setPickPrefs,
} from './db.js';

/** Learning patterns that have passed enough easies first try to move to Grinding. */
export function graduateReady(language: Language, prefs: PickPrefs = getPickPrefs()): Topic[] {
  return learningTopics(prefs).filter((t) => readyToGraduate(getLearningFirstTries(language, t)));
}

export function pickPrefsInfo(language: Language = getActiveLanguage()): PickPrefsInfo {
  const prefs = getPickPrefs();
  const hist = getTopicHistory(language);
  const history: PickPrefsInfo['history'] = {};
  for (const t of TOPICS) {
    const h = hist.get(t);
    if (h) history[t] = h;
  }
  return {
    saved: hasSavedPickPrefs(),
    ready: graduateReady(language, prefs),
    suggestNext: suggestNextToLearn(prefs.patterns),
    history,
    summary: describePickPrefs(prefs),
  };
}

/** Validate a partial update against the current prefs: an error message, or null. */
export function checkPickPrefsUpdate(raw: unknown): string | null {
  return validatePickPrefs(raw) ?? validateMergedPickPrefs(mergePickPrefs(raw, getPickPrefs()));
}

/** Apply a (validated) partial update. */
export function applyPickPrefsUpdate(raw: unknown): void {
  setPickPrefs(mergePickPrefs(raw, getPickPrefs()));
}
