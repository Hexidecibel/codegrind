// =============================================================================
// PickPrefsPanel — "what it gives you", on one screen
// =============================================================================
// Difficulty chips, a reviews toggle, and every pattern with a three-way
// control: Grinding (feeds the daily mediums), Learning (lesson first, then
// easy ones, at most two at a time), Later (never served, still listed so it
// can be promoted). Reads and writes GET/PUT /api/settings `pickPrefs`; the
// server validates (one Grinding pattern minimum, two Learning maximum) and
// this panel mirrors those rules so the buttons never offer a refused write.

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, BookOpen, GraduationCap, Loader2, Sparkles } from 'lucide-react';
import type { PickPrefsInfo, Topic } from '@/shared/types';
import {
  FILTER_DIFFICULTIES,
  LEARN_ORDER,
  MAX_LEARNING,
  PATTERN_STATES,
  type FilterDifficulty,
  type PatternState,
  type PickPrefs,
} from '@/shared/pick-prefs';
import { getSettings, updateSettings } from '@/client/lib/api';
import { Switch } from '@/client/components/ui/switch';
import { Button } from '@/client/components/ui/button';
import { humanize } from '@/client/lib/format';
import { cn } from '@/lib/utils';

const DIFF_LABEL: Record<FilterDifficulty, string> = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
const STATE_LABEL: Record<PatternState, string> = { grinding: 'Grinding', learning: 'Learning', later: 'Later' };
const STATE_ON: Record<PatternState, string> = {
  grinding: 'bg-primary text-primary-foreground',
  learning: 'bg-violet-500/80 text-white',
  later: 'bg-muted text-foreground',
};
const GROUP_BLURB: Record<PatternState, string> = {
  grinding: 'Feeds your daily mediums.',
  learning: `Lesson first, then easy ones, one per session. At most ${MAX_LEARNING} at a time.`,
  later: 'Never served. Promote one to Learning when you are ready.',
};

function Chip({
  on,
  disabled,
  onClick,
  children,
}: {
  on: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={on}
      className={cn(
        'rounded-full border px-3 py-1 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        on ? 'border-primary bg-primary/15 text-primary' : 'border-border text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

export function PickPrefsPanel({ compact = false, onChange }: { compact?: boolean; onChange?: (summary: string) => void }) {
  const [prefs, setPrefs] = useState<PickPrefs | null>(null);
  const [info, setInfo] = useState<PickPrefsInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getSettings()
      .then((s) => {
        if (!live) return;
        setPrefs(s.pickPrefs);
        setInfo(s.pickInfo);
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : 'Could not read your settings.');
      });
    return () => {
      live = false;
    };
  }, []);

  const save = useCallback(
    async (patch: Partial<PickPrefs>) => {
      setBusy(true);
      setError(null);
      try {
        const next = await updateSettings({ pickPrefs: patch });
        setPrefs(next.pickPrefs);
        setInfo(next.pickInfo);
        onChange?.(next.pickInfo.summary);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save that.');
      } finally {
        setBusy(false);
      }
    },
    [onChange],
  );

  if (!prefs || !info) {
    return error ? (
      <p className="text-sm text-destructive-foreground">
        <AlertTriangle className="mr-1 inline h-4 w-4" />
        {error}
      </p>
    ) : (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  }

  const countIn = (s: PatternState) => LEARN_ORDER.filter((t) => prefs.patterns[t] === s).length;
  const learningCount = countIn('learning');
  const grindingCount = countIn('grinding');

  const toggleDifficulty = (d: FilterDifficulty) => {
    const on = prefs.difficulties.includes(d);
    if (on && prefs.difficulties.length === 1) return; // keep at least one
    const next = on ? prefs.difficulties.filter((x) => x !== d) : [...prefs.difficulties, d];
    void save({ difficulties: FILTER_DIFFICULTIES.filter((x) => next.includes(x)) });
  };
  const setState = (t: Topic, s: PatternState) => {
    if (prefs.patterns[t] === s) return;
    void save({ patterns: { ...prefs.patterns, [t]: s } });
  };

  const historyLine = (t: Topic) => {
    const h = info.history[t];
    if (!h || h.tried === 0) return 'no attempts yet';
    return `${h.firstTryPassed}/${h.tried} first try`;
  };

  return (
    <div className="space-y-5">
      <p className="text-xs text-muted-foreground">
        Now: <span className="text-foreground">{info.summary}</span>
        {busy && <Loader2 className="ml-2 inline h-3 w-3 animate-spin" />}
      </p>
      {error && (
        <p className="text-sm text-destructive-foreground">
          <AlertTriangle className="mr-1 inline h-4 w-4" />
          {error}
        </p>
      )}

      <div className="space-y-2">
        <div className="text-sm font-medium">Difficulty</div>
        <div className="flex flex-wrap gap-2">
          {FILTER_DIFFICULTIES.map((d) => (
            <Chip key={d} on={prefs.difficulties.includes(d)} disabled={busy} onClick={() => toggleDifficulty(d)}>
              {DIFF_LABEL[d]}
            </Chip>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          Applies to Grinding patterns. Learning patterns are always easy.
        </p>
      </div>

      <label className="flex items-center gap-3">
        <Switch
          checked={prefs.includeReviews}
          disabled={busy}
          onCheckedChange={(v) => void save({ includeReviews: v })}
          aria-label="Include reviews"
        />
        <span className="text-sm">
          {prefs.includeReviews ? 'Include reviews' : 'Fresh only'}
          <span className="block text-xs text-muted-foreground">
            {prefs.includeReviews
              ? 'A problem you missed comes back now and then, labelled Review. Everything else is new to you.'
              : 'Only problems you have never seen. Missed ones wait in the queue until you turn this back on.'}
          </span>
        </span>
      </label>

      {info.ready.map((t) => (
        <div key={t} className="flex flex-wrap items-center gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3">
          <GraduationCap className="h-4 w-4 text-emerald-400" />
          <span className="text-sm">
            You passed 3 of your last 4 {humanize(t)} easies first try. Ready to grind this one?
          </span>
          <Button size="sm" disabled={busy} className="ml-auto" onClick={() => setState(t, 'grinding')}>
            Move to Grinding
          </Button>
        </div>
      ))}

      {info.suggestNext && learningCount < MAX_LEARNING && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-violet-500/40 bg-violet-500/10 p-3">
          <Sparkles className="h-4 w-4 text-violet-300" />
          <span className="text-sm">
            Suggested next to learn: <strong>{humanize(info.suggestNext)}</strong> (asked often in interviews)
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            className="ml-auto"
            onClick={() => setState(info.suggestNext as Topic, 'learning')}
          >
            Start learning
          </Button>
        </div>
      )}

      <div className="space-y-4">
        {PATTERN_STATES.map((group) => {
          const topics = LEARN_ORDER.filter((t) => prefs.patterns[t] === group);
          return (
            <div key={group} className="space-y-1.5">
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-medium">
                  {STATE_LABEL[group]} ({topics.length})
                </span>
                {!compact && <span className="text-xs text-muted-foreground">{GROUP_BLURB[group]}</span>}
              </div>
              {topics.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {group === 'learning' ? 'Nothing yet. Pick one from Later, or take the suggestion above.' : 'None.'}
                </p>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {topics.map((t) => (
                    <li key={t} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
                      <span className="min-w-[8rem] text-sm">{humanize(t)}</span>
                      <span className="text-xs text-muted-foreground">{historyLine(t)}</span>
                      {group === 'learning' && (
                        <Link
                          to={`/study?topic=${encodeURIComponent(t)}`}
                          className="tap-link inline-flex items-center gap-1 text-xs text-violet-300 hover:underline"
                        >
                          <BookOpen className="h-3 w-3" /> Lesson
                        </Link>
                      )}
                      <div
                        role="radiogroup"
                        aria-label={`${humanize(t)} state`}
                        className="ml-auto inline-flex overflow-hidden rounded-md border border-border"
                      >
                        {PATTERN_STATES.map((s) => {
                          const on = prefs.patterns[t] === s;
                          const blocked =
                            busy ||
                            (s === 'learning' && !on && learningCount >= MAX_LEARNING) ||
                            (group === 'grinding' && !on && grindingCount <= 1);
                          return (
                            <button
                              key={s}
                              type="button"
                              role="radio"
                              aria-checked={on}
                              disabled={blocked}
                              onClick={() => setState(t, s)}
                              title={
                                s === 'learning' && !on && learningCount >= MAX_LEARNING
                                  ? `Learn at most ${MAX_LEARNING} at a time`
                                  : undefined
                              }
                              className={cn(
                                'px-2.5 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                                on ? STATE_ON[s] : 'text-muted-foreground hover:text-foreground',
                              )}
                            >
                              {STATE_LABEL[s]}
                            </button>
                          );
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
