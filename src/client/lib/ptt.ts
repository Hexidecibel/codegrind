// =============================================================================
// ptt — push-to-talk key rules for Listen (pure)
// =============================================================================
// One key does two things:
//   hold  (>= PTT_TAP_MS)  mic on while held, off on release
//   tap   (<  PTT_TAP_MS)  toggles hands-free: a tap with the mic off leaves
//                          it on; a tap with the mic on turns it off
// The PTT key is the ONE plain key Listen takes even while you type in a
// textarea (so with the default backtick, you can't type a backtick there; pick
// another key if you need one). Everything else typed in a textarea passes
// through. The stream switch (Alt+S) and New problem (Alt+N) are chords, so they
// never eat a letter.

export const PTT_DEFAULT_KEY = '`';
export const PTT_TAP_MS = 250;

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
}

/** The configured PTT key, pressed bare (no Ctrl/⌘/Alt). Shift is allowed (the key value already reflects it). */
export function isPttKey(e: KeyLike, pttKey: string): boolean {
  return !!pttKey && e.key === pttKey && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Alt+S (by physical key, so macOS's Option-S "ß" still counts). */
export function isStreamSwitchKey(e: KeyLike): boolean {
  return !!e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyS' || e.key.toLowerCase() === 's');
}

/** Alt+N: a new problem card (physical key, so macOS's Option-N dead key still counts). */
export function isNewProblemKey(e: KeyLike): boolean {
  return !!e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyN' || e.key.toLowerCase() === 'n');
}

/** Keys that can't be a PTT key: modifiers, Enter/Tab/Escape, and space (it would eat typing). */
export function isBindableKey(e: KeyLike): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (['Shift', 'Control', 'Meta', 'Alt', 'Enter', 'Tab', 'Escape', ' ', 'Backspace', 'Dead', 'Unidentified'].includes(e.key)) return false;
  return e.key.length === 1 || /^F\d{1,2}$/.test(e.key);
}

/** Key down: start the mic if it was off. */
export function pttDown(micWasOn: boolean): { start: boolean } {
  return { start: !micWasOn };
}

/** Key up: should the mic end up on or off? */
export function pttUp(micWasOnBeforePress: boolean, heldMs: number, tapMs = PTT_TAP_MS): 'on' | 'off' {
  if (heldMs < tapMs) return micWasOnBeforePress ? 'off' : 'on';
  return 'off';
}

export const keyLabel = (k: string) => (k === ' ' ? 'Space' : k);
