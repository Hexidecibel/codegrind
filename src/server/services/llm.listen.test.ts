import { describe, expect, it } from 'vitest';
import { coerceListenHint, renderListenHintInput } from './llm.listen.js';

describe('renderListenHintInput', () => {
  it('states the level and language, and lists prior hints', () => {
    const s = renderListenHintInput({
      level: 2,
      transcript: '  find the longest substring  ',
      thinking: 'check all substrings',
      pick: 'two-pointer',
      prior: ['first nudge', ' '],
      languageName: 'Go',
      fence: 'go',
    });
    expect(s).toMatch(/^Help level: 2 \(Clue\)\nLanguage: Go \(fence tag: go\)/);
    expect(s).toContain('find the longest substring');
    expect(s).toContain("User's thinking: check all substrings");
    expect(s).toContain("User's own pattern guess: two-pointer");
    expect(s).toContain('1. first nudge');
    expect(s).not.toContain('2. ');
  });

  it('never asks for level 0 (no AI there): floors at 1', () => {
    expect(renderListenHintInput({ level: 0, transcript: 'x', languageName: 'Go', fence: 'go' })).toMatch(/^Help level: 1 \(Nudge\)/);
  });
});

describe('coerceListenHint', () => {
  it('never throws and fills safe defaults', () => {
    expect(coerceListenHint(null, 3)).toEqual({ pattern: null, thinkingVerdict: 'none', hint: '', level: 3 });
    expect(coerceListenHint({ pattern: 'bogus', thinkingVerdict: 'meh', hint: 7 }, 9)).toEqual({
      pattern: null,
      thinkingVerdict: 'none',
      hint: '',
      level: 5,
    });
  });

  it('keeps a valid answer and cuts tool-call framing off the sink', () => {
    const framing = '\n\n<' + '/invoke>\n';
    const r = coerceListenHint({ pattern: 'sliding-window', thinkingVerdict: 'partly', hint: 'What must stay true?' + framing }, 1);
    expect(r).toEqual({ pattern: 'sliding-window', thinkingVerdict: 'partly', hint: 'What must stay true?', level: 1 });
  });
});
