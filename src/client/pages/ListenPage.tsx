// =============================================================================
// ListenPage — say (or paste) a problem, get help at the level you chose
// =============================================================================
// PRACTICE ONLY. Pick a help level first (0 Silent … 5 Full, remembered), then
// speak or type the problem. Level 0 is AI-free: name the pattern yourself and
// Reveal shows the cached primer for your pick. Levels 1-5 are one small model
// call per click; "One more" climbs exactly one rung and the hints stack.
// Levels 1-2 never name the pattern (the server filters them too).
//
// Phase 2 (all opt-in, mic only):
//   * two streams — speech lands in "Problem" or "My thinking" (button / Alt+S);
//   * push-to-talk — hold the PTT key (default backtick, changeable) to talk,
//     tap it to toggle hands-free. It is the only plain key taken while you type;
//   * live coach (off by default) — after a ~2.5s pause in NEW thinking-aloud,
//     one hint at the CURRENT level (never escalates). Guards in live-coach.ts:
//     8s gap, >= 8 new words, 15 per problem, stops after 2 min of silence.
//
// Built to work in a narrow (~400px) popped-out window: one column, no
// side-by-side layout below `sm`.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertTriangle, ChevronUp, Ear, Eye, Keyboard, Lightbulb, Loader2, Mic, MicOff, Radio, RotateCcw, Sparkles } from 'lucide-react';
import { TOPICS, type Topic } from '@/shared/types';
import {
  LISTEN_LEVELS,
  LISTEN_LIVE_CAP,
  clampLevel,
  nextLevel,
  type ListenHintResponse,
  type ListenLevel,
  type ListenRevealResponse,
} from '@/shared/listen';
import { createLiveCoach, type LiveCoach, type LiveStopReason } from '@/shared/live-coach';
import { PTT_DEFAULT_KEY, isBindableKey, isPttKey, isStreamSwitchKey, keyLabel, pttDown, pttUp } from '@/client/lib/ptt';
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
  live: boolean;
}

type Stream = 'problem' | 'thinking';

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

  const [stream, setStream] = useState<Stream>('problem');
  const [pttKey, setPttKey] = useLocalStorage<string>('cg.listen.pttKey', PTT_DEFAULT_KEY);
  const [binding, setBinding] = useState(false);
  const [liveOn, setLiveOn] = useState(false);
  const [liveCalls, setLiveCalls] = useState(0);
  const [liveInFlight, setLiveInFlight] = useState(false);
  const [liveStopped, setLiveStopped] = useState<LiveStopReason | null>(null);

  // Refs for the speech / key / coach callbacks, which outlive a render.
  const streamRef = useRef(stream);
  streamRef.current = stream;
  const thinkingRef = useRef(thinking);
  const coachRef = useRef<LiveCoach | null>(null);
  const liveCallsRef = useRef(liveCalls);
  liveCallsRef.current = liveCalls;

  const setThinkingText = useCallback((next: string) => {
    thinkingRef.current = next;
    setThinking(next);
  }, []);

  const speech = useSpeechRecognition((chunk) => {
    if (streamRef.current === 'thinking') {
      const next = appendText(thinkingRef.current, chunk);
      setThinkingText(next);
      coachRef.current?.heard(next);
    } else {
      setTranscript((t) => appendText(t, chunk));
      coachRef.current?.poke();
    }
  });

  useEffect(() => {
    getListenEstimate()
      .then((e) => setEstimate(e.hintEstimateUsd))
      .catch(() => {});
  }, []);

  const topLevel: ListenLevel | null = hints.length ? hints[hints.length - 1].level : null;
  const canMore = topLevel === null ? chosen === 0 : topLevel < 5;

  const ask = useCallback(
    async (lv: ListenLevel, live = false, thinkingText = thinking) => {
      if (busy) return;
      if (!transcript.trim()) {
        if (!live) setError('Say or type the problem first.');
        return;
      }
      setBusy(true);
      if (!live) setError(null);
      try {
        const r: ListenHintResponse = await listenHint({
          sessionId,
          transcript,
          thinking: thinkingText,
          level: lv,
          pick,
          prior: hints.map((h) => h.text),
          live,
        });
        setSessionId(r.sessionId);
        setSessionCost(r.sessionCostUsd);
        setLiveCalls(r.liveCalls);
        setHints((hs) => [...hs, { level: r.level, text: r.text, pattern: r.pattern, filtered: r.filtered, live }]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (live && /capped/i.test(msg)) coachRef.current?.stop('cap');
        else setError(msg);
      } finally {
        setBusy(false);
      }
    },
    [busy, hints, pick, sessionId, thinking, transcript]
  );

  // The live coach asks at the CURRENT level: the top hint's, else the chosen one. Never higher.
  const liveSendRef = useRef<(text: string) => Promise<void>>(async () => {});
  liveSendRef.current = (text: string) => ask(topLevel ?? chosen, true, text);

  const liveArmed = liveOn && speech.listening && chosen > 0;
  useEffect(() => {
    if (!liveArmed) return;
    setLiveStopped(null);
    const coach = createLiveCoach({
      send: (text) => liveSendRef.current(text),
      onChange: (st) => setLiveInFlight(st.inFlight),
      onStop: (reason) => {
        if (reason === 'user') return;
        setLiveStopped(reason);
        setLiveOn(false);
        if (reason === 'silence') speechStopRef.current();
      },
      config: { cap: Math.max(0, LISTEN_LIVE_CAP - liveCallsRef.current) },
    });
    coachRef.current = coach;
    return () => {
      coach.stop('user');
      if (coachRef.current === coach) coachRef.current = null;
      setLiveInFlight(false);
    };
  }, [liveArmed]);
  const speechStopRef = useRef(speech.stop);
  speechStopRef.current = speech.stop;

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
    setThinkingText('');
    setLiveOn(false);
    setLiveCalls(0);
    setLiveStopped(null);
    setStream('problem');
    setPick(null);
    setSessionId(null);
    setHints([]);
    setReveal(null);
    setError(null);
    setSessionCost(0);
  }, [speech, setThinkingText]);

  // Ctrl/⌘+Enter: the primary action (Reveal at 0 before any hint, else hint / one more).
  const primary = useMemo(() => {
    if (chosen === 0 && hints.length === 0) return () => void doReveal();
    if (hints.length === 0) return () => void ask(chosen);
    return canMore ? more : null;
  }, [ask, canMore, chosen, doReveal, hints.length, more]);
  const primaryRef = useRef(primary);
  primaryRef.current = primary;

  // Keys. Ctrl/⌘+Enter = primary; Alt+S = switch stream; the PTT key = hold to talk / tap to toggle.
  // The PTT key is taken even inside a textarea (that is the one exception); nothing else is.
  const keyState = useRef({ pttKey, binding, speech });
  keyState.current = { pttKey, binding, speech };
  const pressRef = useRef<{ at: number; wasOn: boolean } | null>(null);
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      const k = keyState.current;
      if (k.binding) {
        e.preventDefault();
        if (e.key === 'Escape') setBinding(false);
        else if (isBindableKey(e)) {
          setPttKey(e.key);
          setBinding(false);
        }
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        primaryRef.current?.();
        return;
      }
      if (isStreamSwitchKey(e)) {
        e.preventDefault();
        setStream((s) => (s === 'problem' ? 'thinking' : 'problem'));
        return;
      }
      if (!k.speech.supported || !isPttKey(e, k.pttKey)) return;
      e.preventDefault();
      if (e.repeat || pressRef.current) return;
      pressRef.current = { at: performance.now(), wasOn: k.speech.listening };
      if (pttDown(k.speech.listening).start) k.speech.start();
    };
    const onUp = (e: KeyboardEvent) => {
      const press = pressRef.current;
      if (!press || e.key !== keyState.current.pttKey) return;
      e.preventDefault();
      pressRef.current = null;
      if (pttUp(press.wasOn, performance.now() - press.at) === 'off') keyState.current.speech.stop();
    };
    // A held key released outside the window would otherwise leave the mic on.
    const onBlur = () => {
      const press = pressRef.current;
      pressRef.current = null;
      if (press && !press.wasOn) keyState.current.speech.stop();
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [setPttKey]);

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

        {/* Mic: which stream it writes to, push-to-talk. */}
        <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
          {speech.supported ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={speech.listening ? 'default' : 'outline'}
                  onClick={speech.toggle}
                  className="gap-1.5"
                  aria-pressed={speech.listening}
                >
                  {speech.listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  {speech.listening ? 'Stop' : 'Mic'}
                </Button>
                <span className="text-xs text-muted-foreground">into</span>
                <div className="inline-flex rounded-md border border-border p-0.5" role="radiogroup" aria-label="Speech goes to">
                  {(['problem', 'thinking'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      role="radio"
                      aria-checked={stream === st}
                      onClick={() => setStream(st)}
                      className={cn(
                        'min-h-8 rounded px-2.5 text-xs transition-colors',
                        stream === st ? 'bg-primary/15 font-semibold text-primary' : 'text-muted-foreground hover:bg-secondary'
                      )}
                    >
                      {st === 'problem' ? 'Problem' : 'My thinking'}
                    </button>
                  ))}
                </div>
              </div>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground pointer-coarse:hidden">
                <Keyboard className="h-3.5 w-3.5" />
                <span>
                  Hold <kbd className="rounded border border-border px-1">{keyLabel(pttKey)}</kbd> to talk, tap it to toggle ·{' '}
                  <kbd className="rounded border border-border px-1">Alt+S</kbd> switches stream.
                </span>
                <button type="button" onClick={() => setBinding((v) => !v)} className="underline">
                  {binding ? 'press a key… (Esc cancels)' : 'change key'}
                </button>
              </p>
              <p className="text-[11px] text-muted-foreground pointer-coarse:hidden">
                The talk key is the only plain key Listen takes while you type in a box, so it won&apos;t type there; pick another
                key if you need it. Everything else types normally.
              </p>
            </>
          ) : (
            <p className="text-[11px] text-muted-foreground">No speech input in this browser: type or paste.</p>
          )}
          {speech.error && <p className="text-xs text-destructive-foreground">{speech.error}</p>}
        </section>

        {/* The problem, heard or typed. */}
        <section
          className={cn(
            'space-y-2 rounded-xl border bg-card p-3 sm:p-4',
            speech.listening && stream === 'problem' ? 'border-primary' : 'border-border'
          )}
        >
          <h2 className="text-sm font-semibold">Problem</h2>
          <textarea
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            rows={5}
            {...ANSWER_TEXTAREA}
            placeholder="Read the problem aloud with the mic on, or type / paste it here."
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-primary"
          />
          {speech.listening && stream === 'problem' && (
            <p className="min-h-4 text-xs italic text-muted-foreground" aria-live="polite">
              {speech.interim || 'listening…'}
            </p>
          )}
        </section>

        {/* Optional: my thinking (+ the live coach, which listens to this stream). */}
        <section
          className={cn(
            'space-y-2 rounded-xl border bg-card p-3 sm:p-4',
            speech.listening && stream === 'thinking' ? 'border-primary' : 'border-border'
          )}
        >
          <h2 className="text-sm font-semibold">
            My thinking <span className="font-normal text-muted-foreground">(optional{chosen === 0 ? ' — your approach' : ' — the hint confirms or redirects it'})</span>
          </h2>
          <textarea
            value={thinking}
            onChange={(e) => setThinkingText(e.target.value)}
            rows={3}
            {...ANSWER_TEXTAREA}
            placeholder="What you'd try, and roughly what it costs. Or think aloud with the mic on this stream."
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-primary"
          />
          {speech.listening && stream === 'thinking' && (
            <p className="min-h-4 text-xs italic text-muted-foreground" aria-live="polite">
              {speech.interim || 'listening…'}
            </p>
          )}
          {speech.supported && chosen > 0 && (
            <div className="space-y-1 rounded-lg border border-border/60 p-2">
              <label className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={liveOn}
                  disabled={liveCalls >= LISTEN_LIVE_CAP}
                  onChange={(e) => {
                    setLiveOn(e.target.checked);
                    setLiveStopped(null);
                  }}
                  className="accent-primary"
                />
                <Radio className={cn('h-3.5 w-3.5', liveArmed ? 'text-primary' : 'text-muted-foreground')} />
                <span className="font-semibold">Live coach</span>
                {liveInFlight && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span className="ml-auto tabular-nums text-muted-foreground">
                  live {liveCalls}/{LISTEN_LIVE_CAP} · session {usd(sessionCost)}
                </span>
              </label>
              <p className="text-[11px] text-muted-foreground">
                {liveOn && !speech.listening
                  ? 'Waiting for the mic.'
                  : liveOn && stream !== 'thinking'
                    ? 'Switch the mic to My thinking and talk it through.'
                    : `After you pause thinking aloud, one hint at your current level (${LISTEN_LEVELS[topLevel ?? chosen].label}); it never climbs. ≥8 new words, 8s apart, stops after 2 min quiet.`}
                {liveStopped === 'cap' && ' Stopped: the 15-call cap for this problem.'}
                {liveStopped === 'silence' && ' Stopped after 2 minutes of quiet (mic off too).'}
              </p>
            </div>
          )}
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
                  {h.live && <span className="rounded border border-border px-1">live</span>}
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
