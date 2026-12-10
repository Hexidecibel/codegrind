import { describe, expect, it } from 'vitest';
import { coerceListenExtract, renderListenExtractInput } from './llm.listen-extract.js';

describe('renderListenExtractInput', () => {
  it('lists existing cards (or none) before the transcript', () => {
    expect(renderListenExtractInput({ transcript: ' hello ', cards: [] })).toBe(
      'Existing cards:\n(none)\n\nTranscript (speech-to-text, may be garbled):\nhello'
    );
    const m = renderListenExtractInput({ transcript: 'x', cards: [{ id: 'c2', title: '', statement: 'a\n  b' }] });
    expect(m).toContain('- c2: (untitled): a b');
  });
});

describe('coerceListenExtract', () => {
  it('drops empty entries, derives the outcome from the content, never throws', () => {
    expect(coerceListenExtract(null)).toEqual({ outcome: 'no_problem', problems: [], followUps: [] });
    const r = coerceListenExtract({
      outcome: 'no_problem',
      problems: [{ title: 'Two Sum', statement: 'Return the two indices.' }, { title: 'x', statement: '' }, 7],
      followUps: [{ card: 'P1', constraint: '' }, { card: 'c1', constraint: 'Sorted input?' }],
    });
    expect(r).toEqual({
      outcome: 'found',
      problems: [{ title: 'Two Sum', statement: 'Return the two indices.' }],
      followUps: [{ card: 'c1', constraint: 'Sorted input?' }],
    });
  });
});
