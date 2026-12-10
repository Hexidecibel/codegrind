// The Listen page as markup: the level slider, the problem box, and the
// graceful no-speech path (no SpeechRecognition on `window` here).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { ListenPage } from './ListenPage';

function withLevel(level: string | null, extra: Record<string, unknown> = {}, store: Record<string, string> = {}) {
  vi.stubGlobal('window', {
    localStorage: { getItem: (k: string) => (k === 'cg.listen.level' ? level : (store[k] ?? null)), setItem() {} },
    innerWidth: 400,
    ...extra,
  });
}
class FakeRecognition {}
const render = () =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={['/listen']}>
      <ListenPage />
    </MemoryRouter>,
  );

afterEach(() => vi.unstubAllGlobals());

describe('ListenPage', () => {
  it('defaults to Nudge, offers a hint, and falls back to typing without speech support', () => {
    withLevel(null);
    const html = render();
    expect(html).toContain('Help level: 1 · Nudge');
    expect(html).toContain('No speech input in this browser');
    expect(html).toMatch(/Hint \(Nudge\)/);
    expect(html).not.toContain('Your pattern');
  });

  it('level 0 shows the pattern picker and a free Reveal, no hint button', () => {
    withLevel('0');
    const html = render();
    expect(html).toContain('Help level: 0 · Silent');
    expect(html).toContain('Your pattern');
    expect(html).toContain('Sliding-Window');
    expect(html).toMatch(/Reveal/);
    expect(html).not.toMatch(/Hint \(/);
  });

  it('remembers the chosen level', () => {
    withLevel('4');
    expect(render()).toContain('Help level: 4 · Approach');
  });

  it('with speech: stream switch, push-to-talk rule, and the live coach (off, 0/15)', () => {
    withLevel('2', { webkitSpeechRecognition: FakeRecognition });
    const html = render();
    expect(html).toContain('My thinking</button>');
    expect(html).toMatch(/Hold <kbd[^>]*>`<\/kbd> to talk, tap it to toggle/);
    expect(html).toContain('Alt+S');
    expect(html).toContain('only plain key Listen takes');
    expect(html).toContain('Live coach');
    expect(html).toContain('live 0/15');
    expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
  });

  it('uses the saved push-to-talk key; no live coach at level 0', () => {
    withLevel('0', { webkitSpeechRecognition: FakeRecognition }, { 'cg.listen.pttKey': JSON.stringify('F8') });
    const html = render();
    expect(html).toMatch(/Hold <kbd[^>]*>F8<\/kbd>/);
    expect(html).not.toContain('Live coach');
  });
});
