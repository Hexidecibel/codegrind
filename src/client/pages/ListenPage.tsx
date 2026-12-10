// =============================================================================
// ListenPage — say (or paste) problems, get help at the level you chose
// =============================================================================
// PRACTICE ONLY. A session is an ordered list of problem CARDS (tabs). Each card
// has its own problem, help level, hint stack, follow-up variants, thinking and
// live-coach counter; speech, hints and the live coach go to the ACTIVE card.
// Pick a help level first (0 Silent … 5 Full, remembered as the default for
// new cards). Level 0 is AI-free: name the pattern yourself and Reveal shows
// the cached primer for your pick. Levels 1-5 are one small model call per
// click; "One more" climbs exactly one rung and the hints stack. Levels 1-2
// never name the pattern (the server filters them too).
//
//   * New problem (button / Alt+N) starts a card; "Add follow-up" stores a
//     variant on the card ("what if it's sorted?") and later hints address the
//     newest variant in the context of the original.
//   * Extract problems — ONE small call on what the Problem stream heard:
//     proposes clean cards (and follow-ups for existing cards) to edit and
//     accept or discard BEFORE any hint. Nothing found → "No problem found".
//   * Two streams — speech lands in "Problem" or "My thinking" (button / Alt+S);
//     push-to-talk (hold the PTT key, tap to toggle hands-free).
//   * Live coach (off by default) — after a pause in NEW thinking-aloud, one
//     hint at the card's CURRENT level (never escalates); 15 per card. With it
//     on, the topic watch also reads NEW Problem-stream speech on an
//     established card and, when it sounds like a different problem, SUGGESTS
//     a new card (never switches by itself); 6 checks per session.
//
// Built to work in a narrow (~400px) popped-out window: one column, the tabs
// scroll sideways.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  Check,
  ChevronUp,
  Ear,
  Eye,
  Keyboard,
  Lightbulb,
  ListPlus,
  Loader2,
  Mic,
  MicOff,
  Plus,
  Radio,
  RotateCcw,
  ScanText,
  Sparkles,
  X,
} from 'lucide-react';
import { TOPICS, type Topic } from '@/shared/types';
import { LISTEN_LEVELS, LISTEN_LIVE_CAP, clampLevel, nextLevel, type ListenLevel } from '@/shared/listen';
import { LISTEN_EXTRACT_LIVE_CAP, TOPIC_WATCH_DEFAULTS, tailSince } from '@/shared/listen-extract';
import {
  activeCard,
  cardEstablished,
  cardLabel,
  cardStarted,
  cardsReducer,
  extractRefs,
  initialCards,
  problemText,
  topLevel as topLevelOf,
  type CardsState,
  type ListenCard,
  type ProposedCard,
  type ProposedFollowUp,
} from '@/shared/listen-cards';
import { createLiveCoach, type LiveCoach, type LiveStopReason } from '@/shared/live-coach';
import { PTT_DEFAULT_KEY, isBindableKey, isNewProblemKey, isPttKey, isStreamSwitchKey, keyLabel, pttDown, pttUp } from '@/client/lib/ptt';
import { getListenEstimate, listenExtract, listenHint, listenReveal } from '@/client/lib/api';
import { humanize } from '@/client/lib/format';
import { useLocalStorage } from '@/client/hooks/useLocalStorage';
import { useSpeechRecognition } from '@/client/hooks/useSpeechRecognition';
import { Button } from '@/client/components/ui/button';
import { cn } from '@/lib/utils';
import { ANSWER_TEXTAREA } from '@/client/components/envelope/AnswerChips';
import type { ListenRevealResponse } from '@/shared/listen';

type Stream = 'problem' | 'thinking';

const usd = (n: number | null | undefined) => (n == null ? '—' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);
const appendText = (prev: string, chunk: string) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${chunk.trim()}` : chunk.trim());
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Running average of actual per-call costs (seeded by the server's recent average). */
const nextAvg = (prev: { usd: number | null; n: number }, cost: number | null) =>
  cost == null ? prev : { usd: prev.usd == null || prev.n === 0 ? cost : (prev.usd * prev.n + cost) / (prev.n + 1), n: prev.n + 1 };

export function ListenPage() {
  const [defaultLevel, setDefaultLevel] = useLocalStorage<number>('cg.listen.level', 1);
  const [cs, dispatch] = useReducer(cardsReducer, clampLevel(defaultLevel), initialCards);
  const card = activeCard(cs);
  const chosen = card.level;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionCost, setSessionCost] = useState(0);
  // Cost per call: the server's recent ACTUAL average, then each call's recorded cost folded in.
  const [hintCost, setHintCost] = useState<{ usd: number | null; n: number; actual: boolean }>({ usd: null, n: 0, actual: false });
  const [extractCost, setExtractCost] = useState<{ usd: number | null; n: number; actual: boolean }>({ usd: null, n: 0, actual: false });
  const [extractLiveCalls, setExtractLiveCalls] = useState(0);
  const [followUpDraft, setFollowUpDraft] = useState('');

  const [stream, setStream] = useState<Stream>('problem');
  const [pttKey, setPttKey] = useLocalStorage<string>('cg.listen.pttKey', PTT_DEFAULT_KEY);
  const [binding, setBinding] = useState(false);
  const [liveOn, setLiveOn] = useState(false);
  const [liveInFlight, setLiveInFlight] = useState(false);
  const [watchInFlight, setWatchInFlight] = useState(false);
  const [liveStopped, setLiveStopped] = useState<LiveStopReason | null>(null);

  // Refs for the speech / key / coach callbacks, which outlive a render.
  const csRef = useRef<CardsState>(cs);
  csRef.current = cs;
  const streamRef = useRef(stream);
  streamRef.current = stream;
  const coachRef = useRef<LiveCoach | null>(null);
  const watchRef = useRef<LiveCoach | null>(null);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  const speech = useSpeechRecognition((chunk) => {
    const cur = activeCard(csRef.current);
    if (streamRef.current === 'thinking') {
      const next = appendText(cur.thinking, chunk);
      dispatch({ type: 'thinking', text: next });
      csRef.current = cardsReducer(csRef.current, { type: 'thinking', text: next });
      coachRef.current?.heard(next);
    } else {
      const next = appendText(cur.raw, chunk);
      dispatch({ type: 'appendRaw', chunk });
      csRef.current = cardsReducer(csRef.current, { type: 'appendRaw', chunk });
      coachRef.current?.poke();
      watchRef.current?.heard(next);
    }
  });

  useEffect(() => {
    getListenEstimate()
      .then((e) => {
        setHintCost({ usd: e.hintEstimateUsd, n: e.hintFromLedger ? 1 : 0, actual: e.hintFromLedger });
        setExtractCost({ usd: e.extractEstimateUsd, n: e.extractFromLedger ? 1 : 0, actual: e.extractFromLedger });
      })
      .catch(() => {});
  }, []);

  const topLevel: ListenLevel | null = topLevelOf(card);
  const canMore = topLevel === null ? chosen === 0 : topLevel < 5;
  const lastHint = card.hints[card.hints.length - 1];
  /** A follow-up was added since the last hint: offer a hint on it at the current level. */
  const variantPending = !!lastHint && card.variants.length > lastHint.variant;

  const ask = useCallback(async (lv: ListenLevel, live = false, thinkingText?: string) => {
    const c = activeCard(csRef.current);
    const transcript = problemText(c);
    if (!transcript) {
      if (!live) setError('Say or type the problem first.');
      return;
    }
    setBusy(true);
    if (!live) setError(null);
    try {
      const r = await listenHint({
        sessionId: sessionRef.current,
        cardId: c.id,
        title: c.title,
        transcript,
        variants: c.variants,
        thinking: thinkingText ?? c.thinking,
        level: lv,
        pick: c.pick,
        prior: c.hints.map((h) => h.text),
        live,
      });
      setSessionId(r.sessionId);
      sessionRef.current = r.sessionId;
      setSessionCost(r.sessionCostUsd);
      setHintCost((p) => ({ ...nextAvg(p, r.costUsd), actual: p.actual || r.costUsd != null }));
      dispatch({
        type: 'hint',
        cardId: c.id,
        hint: { level: r.level, text: r.text, pattern: r.pattern, filtered: r.filtered, live },
        liveCalls: r.liveCalls,
      });
    } catch (e) {
      const msg = errText(e);
      if (live && /capped/i.test(msg)) coachRef.current?.stop('cap');
      else setError(msg);
    } finally {
      setBusy(false);
    }
  }, []);

  /** Manual: everything the Problem stream heard on this card. Live: only the new tail. */
  const extract = useCallback(async (live: boolean, chunk?: string) => {
    const s = csRef.current;
    const c = activeCard(s);
    const transcript = live ? (chunk ?? '') : c.raw.trim();
    if (!transcript.trim()) {
      if (!live) setError('Nothing heard in Problem yet: read it aloud or paste it first.');
      return;
    }
    if (!live) {
      setExtracting(true);
      setError(null);
    }
    try {
      const r = await listenExtract({
        sessionId: sessionRef.current,
        transcript,
        cards: live ? extractRefs(s) : extractRefs(s, c.id),
        live,
      });
      setSessionId(r.sessionId);
      sessionRef.current = r.sessionId;
      setSessionCost(r.sessionCostUsd);
      setExtractLiveCalls(r.extractLiveCalls);
      setExtractCost((p) => ({ ...nextAvg(p, r.costUsd), actual: p.actual || r.costUsd != null }));
      dispatch({ type: 'extracted', problems: r.problems, followUps: r.followUps, live });
    } catch (e) {
      const msg = errText(e);
      if (live && /capped/i.test(msg)) watchRef.current?.stop('cap');
      else if (!live) setError(msg);
    } finally {
      if (!live) setExtracting(false);
    }
  }, []);

  // The live coach asks at the card's CURRENT level: the top hint's, else the chosen one. Never higher.
  const liveSendRef = useRef<(text: string) => Promise<void>>(async () => {});
  liveSendRef.current = (text: string) => ask(topLevel ?? chosen, true, text);
  const speechStopRef = useRef(speech.stop);
  speechStopRef.current = speech.stop;

  // One coach per card: its cap is what is left of that card's 15.
  const liveArmed = liveOn && speech.listening && chosen > 0;
  useEffect(() => {
    if (!liveArmed) return;
    setLiveStopped(null);
    const c = activeCard(csRef.current);
    const coach = createLiveCoach({
      send: (text) => liveSendRef.current(text),
      onChange: (st) => setLiveInFlight(st.inFlight),
      onStop: (reason) => {
        if (reason === 'user') return;
        setLiveStopped(reason);
        if (reason === 'silence') {
          setLiveOn(false);
          speechStopRef.current();
        }
      },
      config: { cap: Math.max(0, LISTEN_LIVE_CAP - c.liveCalls) },
      baseline: c.thinking,
    });
    coachRef.current = coach;
    return () => {
      coach.stop('user');
      if (coachRef.current === coach) coachRef.current = null;
      setLiveInFlight(false);
    };
  }, [liveArmed, cs.activeId]);

  // The topic watch: new Problem-stream speech on an ESTABLISHED card → one extraction
  // (debounced, enough new words, capped per session) → a suggestion, never a switch.
  const extractLiveCallsRef = useRef(extractLiveCalls);
  extractLiveCallsRef.current = extractLiveCalls;
  const established = cardEstablished(card);
  const watchArmed = liveOn && speech.listening && established && extractLiveCalls < LISTEN_EXTRACT_LIVE_CAP;
  useEffect(() => {
    if (!watchArmed) return;
    const c = activeCard(csRef.current);
    let lastSent = c.raw;
    const watch = createLiveCoach({
      send: (text) => {
        const tail = tailSince(lastSent, text);
        lastSent = text;
        return extract(true, tail);
      },
      onChange: (st) => setWatchInFlight(st.inFlight),
      config: { ...TOPIC_WATCH_DEFAULTS, cap: Math.max(0, LISTEN_EXTRACT_LIVE_CAP - extractLiveCallsRef.current) },
      baseline: c.raw,
    });
    watchRef.current = watch;
    return () => {
      watch.stop('user');
      if (watchRef.current === watch) watchRef.current = null;
      setWatchInFlight(false);
    };
  }, [watchArmed, cs.activeId, extract]);

  const doReveal = useCallback(async () => {
    const c = activeCard(csRef.current);
    if (!c.pick) {
      setError('Pick a pattern first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await listenReveal({
        sessionId: sessionRef.current,
        cardId: c.id,
        title: c.title,
        transcript: problemText(c),
        pick: c.pick,
        approach: c.thinking,
      });
      setSessionId(r.sessionId);
      sessionRef.current = r.sessionId;
      dispatch({ type: 'reveal', cardId: c.id, reveal: r });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const more = useCallback(() => {
    void ask(topLevel === null ? nextLevel(chosen) : nextLevel(topLevel));
  }, [ask, chosen, topLevel]);

  const newProblem = useCallback(() => {
    dispatch({ type: 'new', level: clampLevel(defaultLevel) });
    setStream('problem');
    setLiveStopped(null);
    setError(null);
    setFollowUpDraft('');
  }, [defaultLevel]);
  const newProblemRef = useRef(newProblem);
  newProblemRef.current = newProblem;

  const resetAll = useCallback(() => {
    speech.stop();
    dispatch({ type: 'reset', level: clampLevel(defaultLevel) });
    setLiveOn(false);
    setLiveStopped(null);
    setStream('problem');
    setSessionId(null);
    sessionRef.current = null;
    setError(null);
    setSessionCost(0);
    setExtractLiveCalls(0);
    setFollowUpDraft('');
  }, [speech, defaultLevel]);

  const addFollowUp = useCallback(() => {
    if (!followUpDraft.trim()) return;
    dispatch({ type: 'addVariant', constraint: followUpDraft });
    setFollowUpDraft('');
  }, [followUpDraft]);

  // Ctrl/⌘+Enter: the primary action (Reveal at 0 before any hint, else hint / follow-up hint / one more).
  const primary = useMemo(() => {
    if (chosen === 0 && card.hints.length === 0) return () => void doReveal();
    if (card.hints.length === 0) return () => void ask(chosen);
    if (variantPending && topLevel !== null) return () => void ask(topLevel);
    return canMore ? more : null;
  }, [ask, canMore, card.hints.length, chosen, doReveal, more, topLevel, variantPending]);
  const primaryRef = useRef(primary);
  primaryRef.current = primary;

  // Keys. Ctrl/⌘+Enter = primary; Alt+S = switch stream; Alt+N = new problem;
  // the PTT key = hold to talk / tap to toggle. The PTT key is taken even inside
  // a textarea (that is the one exception); nothing else is.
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
      if (isNewProblemKey(e)) {
        e.preventDefault();
        newProblemRef.current();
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
  const started = cardStarted(card);
  const liveSuggestions = cs.proposals.filter((p) => p.live);
  const manualProposals = cs.proposals.filter((p) => !p.live);
  const labelOf = (id: string) => {
    const i = cs.cards.findIndex((c) => c.id === id);
    return i < 0 ? id : cardLabel(cs.cards[i], i);
  };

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

        {/* Problem cards: the active one gets speech, hints and the live coach. */}
        <CardTabs cards={cs.cards} activeId={cs.activeId} onSelect={(id) => dispatch({ type: 'select', id })} onNew={newProblem} />

        {/* Topic watch: a suggestion, never a switch. */}
        {liveSuggestions.map((p) => (
          <div key={p.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/60 bg-primary/5 p-2.5 text-sm" role="status">
            <ListPlus className="h-4 w-4 text-primary" />
            <span className="min-w-0 flex-1">
              Looks like a new problem: <b>{p.title || p.statement.slice(0, 60)}</b>. Start card?
            </span>
            <Button size="sm" onClick={() => dispatch({ type: 'acceptProposal', id: p.id, activate: true, level: clampLevel(defaultLevel) })}>
              Start card
            </Button>
            <Button size="sm" variant="ghost" onClick={() => dispatch({ type: 'discardProposal', id: p.id })} aria-label="Dismiss">
              <X className="h-4 w-4" />
            </Button>
          </div>
        ))}

        {/* Help level — chosen BEFORE asking, per card. */}
        <section className="space-y-2 rounded-xl border border-border bg-card p-3 sm:p-4">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor="listen-level" className="text-sm font-semibold">
              Help level: {chosen} · {meta.label}
            </label>
            {chosen > 0 && hintCost.usd !== null && (
              <span className="text-[11px] text-muted-foreground" title={hintCost.actual ? 'average of recent recorded calls' : 'a guess until the first call'}>
                ≈{usd(hintCost.usd)} / hint
              </span>
            )}
          </div>
          <input
            id="listen-level"
            type="range"
            min={0}
            max={5}
            step={1}
            value={chosen}
            disabled={started}
            onChange={(e) => {
              const lv = clampLevel(Number(e.target.value));
              setDefaultLevel(lv);
              dispatch({ type: 'level', level: lv });
            }}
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
            {started && ' (Locked for this card — "One more" climbs a rung; New problem starts another card.)'}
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
                  <kbd className="rounded border border-border px-1">Alt+S</kbd> switches stream ·{' '}
                  <kbd className="rounded border border-border px-1">Alt+N</kbd> new problem.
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

        {/* The problem, heard or typed; the clean statement; follow-ups. */}
        <section
          className={cn(
            'space-y-2 rounded-xl border bg-card p-3 sm:p-4',
            speech.listening && stream === 'problem' ? 'border-primary' : 'border-border'
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">Problem</h2>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void extract(false)}
              disabled={extracting || !card.raw.trim()}
              className="ml-auto h-7 gap-1.5 px-2 text-xs"
              title="One small AI call: pull clean problem statements out of what was heard. Nothing is hinted until you accept."
            >
              {extracting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanText className="h-3.5 w-3.5" />}
              Extract problems
              {extractCost.usd !== null && <span className="opacity-70">≈{usd(extractCost.usd)}</span>}
            </Button>
          </div>
          <textarea
            value={card.raw}
            onChange={(e) => dispatch({ type: 'raw', text: e.target.value })}
            rows={card.statement ? 3 : 5}
            {...ANSWER_TEXTAREA}
            placeholder="Read the problem aloud with the mic on, or type / paste it here. Messy is fine: Extract problems cleans it up."
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm outline-none focus:border-primary"
          />
          {speech.listening && stream === 'problem' && (
            <p className="min-h-4 text-xs italic text-muted-foreground" aria-live="polite">
              {speech.interim || 'listening…'}
              {watchInFlight && ' · checking for a new problem…'}
            </p>
          )}
          {cs.noProblem && <p className="text-xs text-muted-foreground">No problem found in that transcript. Nothing was hinted.</p>}

          {manualProposals.length > 0 && (
            <ProposalList
              proposals={manualProposals}
              onEdit={(id, patch) => dispatch({ type: 'editProposal', id, ...patch })}
              onAccept={(id) => dispatch({ type: 'acceptProposal', id, activate: false, level: clampLevel(defaultLevel) })}
              onDiscard={(id) => dispatch({ type: 'discardProposal', id })}
            />
          )}
          {cs.followUps.length > 0 && (
            <FollowUpList
              followUps={cs.followUps}
              labelOf={labelOf}
              onAccept={(id) => dispatch({ type: 'acceptFollowUp', id })}
              onDiscard={(id) => dispatch({ type: 'discardFollowUp', id })}
            />
          )}

          {card.statement && (
            <div className="space-y-1.5 rounded-lg border border-border/60 p-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold">Clean statement</span>
                <span className="text-[11px] text-muted-foreground">(hints use this)</span>
              </div>
              <input
                value={card.title}
                onChange={(e) => dispatch({ type: 'title', text: e.target.value })}
                placeholder="Title"
                aria-label="Card title"
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus:border-primary"
              />
              <textarea
                value={card.statement}
                onChange={(e) => dispatch({ type: 'statement', text: e.target.value })}
                rows={3}
                {...ANSWER_TEXTAREA}
                aria-label="Clean statement"
                className="w-full resize-y rounded-md border border-border bg-background p-2 text-sm outline-none focus:border-primary"
              />
            </div>
          )}

          <div className="space-y-1.5">
            {card.variants.length > 0 && (
              <ol className="space-y-1 text-xs">
                {card.variants.map((v, i) => (
                  <li key={i} className="flex items-start gap-1.5 rounded-md bg-secondary/40 px-2 py-1">
                    <span className="text-muted-foreground">Follow-up {i + 1}{i === card.variants.length - 1 ? ' (current)' : ''}:</span>
                    <span className="min-w-0 flex-1">{v}</span>
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'removeVariant', index: i })}
                      aria-label={`Remove follow-up ${i + 1}`}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ol>
            )}
            <form
              className="flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                addFollowUp();
              }}
            >
              <input
                value={followUpDraft}
                onChange={(e) => setFollowUpDraft(e.target.value)}
                placeholder='Follow-up, e.g. "what if the input is already sorted?"'
                aria-label="Follow-up"
                className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs outline-none focus:border-primary"
              />
              <Button type="submit" size="sm" variant="outline" disabled={!followUpDraft.trim()} className="h-7 gap-1 px-2 text-xs">
                <Plus className="h-3.5 w-3.5" /> Add follow-up
              </Button>
            </form>
          </div>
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
            value={card.thinking}
            onChange={(e) => dispatch({ type: 'thinking', text: e.target.value })}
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
                  live {card.liveCalls}/{LISTEN_LIVE_CAP} · session {usd(sessionCost)}
                </span>
              </label>
              <p className="text-[11px] text-muted-foreground">
                {liveOn && !speech.listening
                  ? 'Waiting for the mic.'
                  : liveOn && stream !== 'thinking'
                    ? 'Switch the mic to My thinking and talk it through.'
                    : `After you pause thinking aloud, one hint at your current level (${LISTEN_LEVELS[topLevel ?? chosen].label}); it never climbs. ≥8 new words, 8s apart, 15 per card, stops after 2 min quiet.`}
                {liveStopped === 'cap' && ' Stopped: the 15-call cap for this card.'}
                {liveStopped === 'silence' && ' Stopped after 2 minutes of quiet (mic off too).'}
              </p>
              <p className="text-[11px] text-muted-foreground">
                While it&apos;s on, new Problem speech on this card that sounds like a different problem is checked (after a pause,
                ≥{TOPIC_WATCH_DEFAULTS.minNewWords} new words, {extractLiveCalls}/{LISTEN_EXTRACT_LIVE_CAP} this session) and
                only suggests a new card.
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
                  aria-checked={card.pick === t}
                  disabled={!!card.reveal}
                  onClick={() => dispatch({ type: 'pick', topic: t as Topic })}
                  className={cn(
                    'min-h-9 rounded-md border px-2 py-1 text-left text-xs transition-colors',
                    card.pick === t ? 'border-primary bg-primary/10' : 'border-border hover:bg-secondary'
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
          {chosen === 0 && !card.reveal && (
            <Button onClick={() => void doReveal()} disabled={busy || !card.pick} className="gap-1.5">
              <Eye className="h-4 w-4" /> Reveal <span className="text-[11px] opacity-70">free</span>
            </Button>
          )}
          {chosen > 0 && card.hints.length === 0 && (
            <Button onClick={() => void ask(chosen)} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lightbulb className="h-4 w-4" />}
              Hint ({meta.label})
            </Button>
          )}
          {variantPending && topLevel !== null && (
            <Button onClick={() => void ask(topLevel)} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lightbulb className="h-4 w-4" />}
              Hint on follow-up ({LISTEN_LEVELS[topLevel].label})
            </Button>
          )}
          {(card.hints.length > 0 || chosen === 0) && canMore && (
            <Button variant="outline" onClick={more} disabled={busy} className="gap-1.5">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ChevronUp className="h-4 w-4" />}
              One more ({LISTEN_LEVELS[topLevel === null ? nextLevel(chosen) : nextLevel(topLevel)].label})
            </Button>
          )}
          {(cs.cards.length > 1 || started || card.raw || card.statement) && (
            <Button variant="ghost" onClick={resetAll} className="ml-auto gap-1.5" title="Clear every card and start a new session">
              <RotateCcw className="h-4 w-4" /> Clear all
            </Button>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground pointer-coarse:hidden">
          Ctrl/⌘+Enter: {chosen === 0 && card.hints.length === 0 ? 'Reveal' : 'Hint / One more'}
        </p>

        {card.reveal && <RevealCard reveal={card.reveal} />}

        {card.hints.length > 0 && (
          <section className="space-y-2" aria-live="polite">
            {card.hints.map((h, i) => (
              <article key={i} className="space-y-1.5 rounded-xl border border-border bg-card p-3 sm:p-4">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  <span className="font-semibold text-foreground">
                    {h.level} · {LISTEN_LEVELS[h.level].label}
                  </span>
                  {h.variant > 0 && <span className="rounded border border-border px-1">follow-up {h.variant}</span>}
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
          Practice drill. Level 0 is free; each hint and each extraction is one small AI call. Needing level 3+ on a card
          nudges that pattern into today&apos;s practice. Prefer cards? <Link to="/recognize" className="underline">Recognize</Link>.
        </p>
      </div>
    </div>
  );
}

function CardTabs({
  cards,
  activeId,
  onSelect,
  onNew,
}: {
  cards: ListenCard[];
  activeId: string;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  return (
    <nav className="flex items-center gap-1.5 overflow-x-auto pb-1" aria-label="Problem cards">
      <div className="flex gap-1" role="tablist">
        {cards.map((c, i) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            aria-selected={c.id === activeId}
            onClick={() => onSelect(c.id)}
            title={problemText(c) || undefined}
            className={cn(
              'flex max-w-[11rem] shrink-0 items-center gap-1 truncate rounded-md border px-2 py-1 text-xs transition-colors',
              c.id === activeId ? 'border-primary bg-primary/10 font-semibold' : 'border-border text-muted-foreground hover:bg-secondary'
            )}
          >
            <span className="truncate">{cardLabel(c, i)}</span>
            {c.hints.length > 0 && <span className="tabular-nums opacity-70">·{c.hints[c.hints.length - 1].level}</span>}
          </button>
        ))}
      </div>
      <Button size="sm" variant="outline" onClick={onNew} className="h-7 shrink-0 gap-1 px-2 text-xs" title="New problem (Alt+N)">
        <Plus className="h-3.5 w-3.5" /> New problem
      </Button>
    </nav>
  );
}

function ProposalList({
  proposals,
  onEdit,
  onAccept,
  onDiscard,
}: {
  proposals: ProposedCard[];
  onEdit: (id: string, patch: { title?: string; statement?: string }) => void;
  onAccept: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  return (
    <div className="space-y-2" aria-label="Proposed problems">
      <p className="text-xs font-semibold">Found {proposals.length === 1 ? 'a problem' : `${proposals.length} problems`}: edit, then accept or discard</p>
      {proposals.map((p) => (
        <div key={p.id} className="space-y-1.5 rounded-lg border border-primary/40 bg-primary/5 p-2">
          <input
            value={p.title}
            onChange={(e) => onEdit(p.id, { title: e.target.value })}
            aria-label="Proposed title"
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm font-semibold outline-none focus:border-primary"
          />
          <textarea
            value={p.statement}
            onChange={(e) => onEdit(p.id, { statement: e.target.value })}
            rows={3}
            {...ANSWER_TEXTAREA}
            aria-label="Proposed statement"
            className="w-full resize-y rounded-md border border-border bg-background p-2 text-sm outline-none focus:border-primary"
          />
          {p.variants.length > 0 && (
            <ul className="list-disc pl-5 text-xs text-muted-foreground">
              {p.variants.map((v, i) => (
                <li key={i}>Follow-up: {v}</li>
              ))}
            </ul>
          )}
          <div className="flex gap-1.5">
            <Button size="sm" onClick={() => onAccept(p.id)} disabled={!p.statement.trim()} className="h-7 gap-1 px-2 text-xs">
              <Check className="h-3.5 w-3.5" /> Accept
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onDiscard(p.id)} className="h-7 gap-1 px-2 text-xs">
              <X className="h-3.5 w-3.5" /> Discard
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

function FollowUpList({
  followUps,
  labelOf,
  onAccept,
  onDiscard,
}: {
  followUps: ProposedFollowUp[];
  labelOf: (cardId: string) => string;
  onAccept: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  return (
    <ul className="space-y-1" aria-label="Proposed follow-ups">
      {followUps.map((f) => (
        <li key={f.id} className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/60 px-2 py-1 text-xs">
          <span className="text-muted-foreground">Follow-up for {labelOf(f.cardId)}:</span>
          <span className="min-w-0 flex-1">{f.constraint}</span>
          <Button size="sm" variant="outline" onClick={() => onAccept(f.id)} className="h-6 px-1.5 text-[11px]">
            Add
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onDiscard(f.id)} className="h-6 px-1.5 text-[11px]" aria-label="Discard follow-up">
            <X className="h-3 w-3" />
          </Button>
        </li>
      ))}
    </ul>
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
