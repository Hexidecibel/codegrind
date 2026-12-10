// =============================================================================
// ListenPage — say (or paste) a problem, get help at the level you chose
// =============================================================================
// PRACTICE ONLY. Pick a help level first (0 Silent … 5 Full, remembered), then
// speak or type the problem. Level 0 is AI-free: name the pattern yourself and
// Reveal shows the cached primer for your pick. Levels 1-5 are one small model
// call per click; "One more" climbs exactly one rung and the hints stack.
// Levels 1-2 never name the pattern (the server filters them too).
//
// Built to work in a narrow (~400px) popped-out window: one column, no
// side-by-side layout below `sm`.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertTriangle, ChevronUp, Ear, Eye, Lightbulb, Loader2, Mic, MicOff, RotateCcw, Sparkles } from 'lucide-react';
import { TOPICS, type Topic } from '@/shared/types';
import {
  LISTEN_LEVELS,
  clampLevel,
  nextLevel,
  type ListenHintResponse,
  type ListenLevel,
  type ListenRevealResponse,
} from '@/shared/listen';
import { getListenEstimate, listenHint, listenReveal } from '@/client/lib/api';
import { humanize } from '@/client/lib/format';
import { useLocalStorage } from '@/client/hooks/useLocalStorage';
import { useSpeechRecognition } from '@/client/hooks/useSpeechRecognition';
import { Button } from '@/client/components/ui/button';
import { cn } from '@/lib/utils';
import { ANSWER_TEXTAREA } from '@/client/components/envelope/AnswerChips';

interface ShownHint {
  level: ListenLevel;
  text: string;
  pattern: Topic | null;
  filtered: boolean;
}

const usd = (n: number | null | undefined) => (n == null ? '—' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);
const appendText = (prev: string, chunk: string) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${chunk}` : chunk);

export function ListenPage() {
  const [level, setLevel] = useLocalStorage<number>('cg.listen.level', 1);
  const chosen = clampLevel(level);
  const [transcript, setTranscript] = useState('');
  const [thinking, setThinking] = useState('');
  const [pick, setPick] = useState<Topic | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [hints, setHints] = useState<ShownHint[]>([]);
  const [reveal, setReveal] = useState<ListenRevealResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionCost, setSessionCost] = useState(0);
  const [estimate, setEstimate] = useState<number | null>(null);

  const speech = useSpeechRecognition((chunk) => setTranscript((t) => appendText(t, chunk)));

  useEffect(() => {
    getListenEstimate()
      .then((e) => setEstimate(e.hintEstimateUsd))
      .catch(() => {});
  }, []);

  const topLevel: ListenLevel | null = hints.length ? hints[hints.length - 1].level : null;
  const canMore = topLevel === null ? chosen === 0 : topLevel < 5;

  const ask = useCallback(
    async (lv: ListenLevel) => {
      if (busy) return;
      if (!transcript.trim()) {
        setError('Say or type the problem first.');
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const r: ListenHintResponse = await listenHint({
          sessionId,
          transcript,
          thinking,
          level: lv,
          pick,
          prior: hints.map((h) => h.text),
        });
        setSessionId(r.sessionId);
        setSessionCost(r.sessionCostUsd);
        setHints((hs) => [...hs, { level: r.level, text: r.text, pattern: r.pattern, filtered: r.filtered }]);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, hints, pick, sessionId, thinking, transcript]
  );

  const doReveal = useCallback(async () => {
    if (!pick) {
      setError('Pick a pattern first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await listenReveal({ sessionId, transcript, pick, approach: thinking });
      setSessionId(r.sessionId);
      setReveal(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [pick, sessionId, thinking, transcript]);

  const more = useCallback(() => {
    void ask(topLevel === null ? nextLevel(chosen) : nextLevel(topLevel));
  }, [ask, chosen, topLevel]);

  const reset = useCallback(() => {
    speech.stop();
    setTranscript('');
    setThinking('');
    setPick(null);
    setSessionId(null);
    setHints([]);
    setReveal(null);
    setError(null);
    setSessionCost(0);
  }, [speech]);

  // Ctrl/⌘+Enter: the primary action (Reveal at 0 before any hint, else hint / one more).
  const primary = useMemo(() => {
    if (chosen === 0 && hints.length === 0) return () => void doReveal();
    if (hints.length === 0) return () => void ask(chosen);
    return canMore ? more : null;
  }, [ask, canMore, chosen, doReveal, hints.length, more]);
  const primaryRef = useRef(primary);
  primaryRef.current = primary;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        primaryRef.current?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const meta = LISTEN_LEVELS[chosen];
  const started = hints.length > 0 || reveal !== null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl space-y-3 p-3 pb-16 sm:space-y-4 sm:p-6">
        <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
            <Ear className="h-6 w-6 text-primary" /> Listen
          </h1>
          <span className="text-xs text-muted-foreground">practice out loud · help at the level you choose</span>
          {sessionCost > 0 && <span className="ml-auto text-xs tabular-nums text-muted-foreground">session {usd(sessionCost)}</span>}
        </header>

        {/* Help level — chosen BEFORE asking. */}
        <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor="listen-level" className="text-sm font-semibold">
              Help level: {chosen} · {meta.label}
            </label>
            {chosen > 0 && estimate !== null && <span className="text-[11px] text-muted-foreground">≈{usd(estimate)} / hint</span>}
          </div>
          <input
            id="listen-level"
            type="range"
            min={0}
            max={5}
            step={1}
            value={chosen}
            disabled={started}
            onChange={(e) => setLevel(clampLevel(Number(e.target.value)))}
            className="w-full accent-primary"
            aria-valuetext={`${chosen} ${meta.label}`}
          />
          <div className="grid grid-cols-6 text-center text-[10px] text-muted-foreground">
            {LISTEN_LEVELS.map((l) => (
              <span key={l.level} className={cn(l.level === chosen && 'font-semibold text-foreground')}>
                {l.label}
              </span>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {meta.blurb}
            {started && ' (Locked for this problem — "One more" climbs a rung; New problem resets.)'}
          </p>
        </section>

        {/* The problem, heard or typed. */}
        <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">Problem</h2>
            {speech.supported ? (
              <Button
                size="sm"
                variant={speech.listening ? 'default' : 'outline'}
                onClick={speech.toggle}
                className="ml-auto gap-1.5"
                aria-pressed={speech.listening}
              >
                {speech.listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                {speech.listening ? 'Stop' : 'Mic'}
              </Button>
            ) : (
              <span className="ml-auto text-[11px] text-muted-foreground">No speech input in this browser: type or paste.</span>
            )}
          </div>
          <textarea
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            rows={5}
            {...ANSWER_TEXTAREA}
            placeholder="Read the problem aloud with the mic on, or type / paste it here."
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-primary"
          />
          {speech.listening && (
            <p className="min-h-4 text-xs italic text-muted-foreground" aria-live="polite">
              {speech.interim || 'listening…'}
            </p>
          )}
          {speech.error && <p className="text-xs text-destructive-foreground">{speech.error}</p>}
        </section>

        {/* Optional: my thinking. */}
        <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
          <h2 className="text-sm font-semibold">
            My thinking <span className="font-normal text-muted-foreground">(optional{chosen === 0 ? ' — your approach' : ' — the hint confirms or redirects it'})</span>
          </h2>
          <textarea
            value={thinking}
            onChange={(e) => setThinking(e.target.value)}
            rows={3}
            {...ANSWER_TEXTAREA}
            placeholder="What you'd try, and roughly what it costs."
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-primary"
          />
        </section>

        {/* Level 0: name it yourself. */}
        {chosen === 0 && (
          <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
            <h2 className="text-sm font-semibold">Your pattern</h2>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3" role="radiogroup" aria-label="Pattern">
              {TOPICS.map((t) => (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={pick === t}
                  disabled={!!reveal}
                  onClick={() => setPick(t)}
                  className={cn(
                    'min-h-9 rounded-md border px-2 py-1 text-left text-xs transition-colors',
                    pick === t ? 'border-primary bg-primary/10' : 'border-border hover:bg-secondary'
                  )}
                >
                  {humanize(t)}
                </button>
              ))}
            </div>
          </section>
        )}

        {error && <p className="text-sm text-destructive-foreground">{error}</p>}

        <div className="flex flex-wrap items-center gap-2">
          {chosen === 0 && !reveal && (
            <Button onClick={() => void doReveal()} disabled={busy || !pick} className="gap-1.5">
              <Eye className="h-4 w-4" /> Reveal <span className="text-[11px] opacity-70">free</span>
            </Button>
          )}
          {chosen > 0 && hints.length === 0 && (
            <Button onClick={() => void ask(chosen)} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lightbulb className="h-4 w-4" />}
              Hint ({meta.label})
            </Button>
          )}
          {(hints.length > 0 || chosen === 0) && canMore && (
            <Button variant="outline" onClick={more} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ChevronUp className="h-4 w-4" />}
              One more ({LISTEN_LEVELS[topLevel === null ? nextLevel(chosen) : nextLevel(topLevel)].label})
            </Button>
          )}
          {(started || transcript) && (
            <Button variant="ghost" onClick={reset} className="ml-auto gap-1.5">
              <RotateCcw className="h-4 w-4" /> New problem
            </Button>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground pointer-coarse:hidden">Ctrl/⌘+Enter: {chosen === 0 && hints.length === 0 ? 'Reveal' : 'Hint / One more'}</p>

        {reveal && <RevealCard reveal={reveal} />}

        {hints.length > 0 && (
          <section className="space-y-2" aria-live="polite">
            {hints.map((h, i) => (
              <article key={i} className="space-y-1.5 rounded-xl border border-border bg-card p-3 sm:p-4">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  <span className="font-semibold text-foreground">
                    {h.level} · {LISTEN_LEVELS[h.level].label}
                  </span>
                  {h.pattern && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-primary">{humanize(h.pattern)}</span>}
                  {h.filtered && <span title="A sentence that named the pattern was removed at this level.">filtered</span>}
                </div>
                <div className="prose-cg text-sm">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{h.text}</ReactMarkdown>
                </div>
              </article>
            ))}
          </section>
        )}

        <p className="pt-2 text-[11px] text-muted-foreground">
          Practice drill. Level 0 is free; each hint is one small AI call. Needing level 3+ nudges that pattern into
          today's practice. Prefer cards? <Link to="/recognize" className="underline">Recognize</Link>.
        </p>
      </div>
    </div>
  );
}

function RevealCard({ reveal }: { reveal: ListenRevealResponse }) {
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-3 sm:p-4">
      <h2 className="text-sm font-semibold">Primer: {humanize(reveal.pick)}</h2>
      {!reveal.primer ? (
        <p className="text-xs text-muted-foreground">
          No cached primer for this pattern yet (Reveal never generates one). Open it from{' '}
          <Link to="/study" className="underline">Learn</Link>, or ask for a hint.
        </p>
      ) : (
        <>
          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">The tell</h3>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              {reveal.primer.cues.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          </div>
          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Skeleton</h3>
            <pre className="overflow-x-auto rounded-lg border border-border bg-muted/30 p-3 text-[12.5px] leading-relaxed">
              <code>{reveal.primer.skeleton}</code>
            </pre>
          </div>
          {reveal.primer.pitfalls.length > 0 && (
            <div className="space-y-1">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-300" /> Pitfalls
              </h3>
              <ul className="list-disc space-y-0.5 pl-5 text-sm">
                {reveal.primer.pitfalls.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            This is the primer for <b>your</b> pick; it doesn't say whether the pick was right. "One more" asks for a
            Nudge, and that call also checks your pick in the log.
          </p>
        </>
      )}
    </section>
  );
}
