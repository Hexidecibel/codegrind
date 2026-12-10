import { describe, expect, it } from 'vitest';
import { isBindableKey, isNewProblemKey, isPttKey, isStreamSwitchKey, pttDown, pttUp } from './ptt';

describe('ptt', () => {
  it('matches the bare PTT key only', () => {
    expect(isPttKey({ key: '`' }, '`')).toBe(true);
    expect(isPttKey({ key: '`', ctrlKey: true }, '`')).toBe(false);
    expect(isPttKey({ key: 'a' }, '`')).toBe(false);
    expect(isPttKey({ key: '`' }, '')).toBe(false);
  });

  it('tap toggles hands-free, hold is momentary', () => {
    expect(pttDown(false)).toEqual({ start: true });
    expect(pttDown(true)).toEqual({ start: false });
    expect(pttUp(false, 100)).toBe('on'); // tap from off: stays on
    expect(pttUp(true, 100)).toBe('off'); // tap from on: off
    expect(pttUp(false, 1200)).toBe('off'); // hold: off on release
    expect(pttUp(true, 1200)).toBe('off');
  });

  it('stream switch is Alt+S by physical key; bindable keys exclude chords and typing keys', () => {
    expect(isStreamSwitchKey({ key: 'ß', code: 'KeyS', altKey: true })).toBe(true);
    expect(isStreamSwitchKey({ key: 's', code: 'KeyS' })).toBe(false);
    expect(isNewProblemKey({ key: 'Dead', code: 'KeyN', altKey: true })).toBe(true);
    expect(isNewProblemKey({ key: 'n', code: 'KeyN' })).toBe(false);
    expect(isNewProblemKey({ key: 'n', code: 'KeyN', altKey: true, ctrlKey: true })).toBe(false);
    expect(isBindableKey({ key: '`' })).toBe(true);
    expect(isBindableKey({ key: 'F8' })).toBe(true);
    expect(isBindableKey({ key: ' ' })).toBe(false);
    expect(isBindableKey({ key: 'Enter' })).toBe(false);
    expect(isBindableKey({ key: 'k', ctrlKey: true })).toBe(false);
  });
});
