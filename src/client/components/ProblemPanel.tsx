import { useEffect, useState, type ReactNode } from 'react';
import { getSettings } from '@/client/lib/api';
import { MINHEAP_HINT } from '@/shared/js-prelude';
import { Link } from 'react-router-dom';
import { patternForTopic, patternHref } from '@/shared/pattern-shapes';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Problem, Difficulty } from '@/shared/types';
import { LANGUAGE_META } from '@/shared/languages';
import { Badge } from '@/client/components/ui/badge';
import { humanize } from '@/client/lib/format';
import { unshownExamples } from '@/client/lib/examples';
import { cn } from '@/lib/utils';

// Same four hues as reflect/chart.DIFFICULTY_COLOR (emerald / amber / rose /
// fuchsia), on the Tailwind scale this badge already used. The badge always
// prints the difficulty word — the emerald↔amber CVD warning on this set is
// only legal with that text label, so never drop it for a bare swatch.
const DIFFICULTY_STYLES: Record<Difficulty, string> = {
  easy: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  medium: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  hard: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
  expert: 'bg-fuchsia-500/15 text-fuchsia-400 border-fuchsia-500/30',
};

export function ProblemPanel({
  problem,
  footer,
  hidePattern = false,
}: {
  problem: Problem;
  /**
   * A mock interview: no topic or pattern badge. Recognising the pattern is
   * part of what the interview grades, and a real one never prints it.
   */
  hidePattern?: boolean;
  /**
   * Rendered at the end of the scrolling column. The phone layout parks the
   * session/stats context down here so the problem statement comes first.
   */
  footer?: ReactNode;
}) {
  // The statement and the structured array are two renderings of the same
  // examples, and problems generated before the prompt forbade it carry both —
  // which is how the pane came to print "Example 1" twice in two different
  // styles. Only the ones the statement has NOT already shown are rendered here.
  // See client/lib/examples.ts for why the de-duplication is per-example and
  // content-based rather than a prompt fix or a markdown edit.
  const examples = unshownExamples(problem.prompt, problem.examples);
  const shape = patternForTopic(problem.topic);
  const [minHeap, setMinHeap] = useState(false);
  const heapish = problem.language === 'javascript' && (problem.topic === 'heap' || /\b(heap|priority queue)\b/i.test(problem.prompt));
  useEffect(() => {
    if (!heapish) return;
    let live = true;
    getSettings()
      .then((s) => live && setMinHeap(s.jsMinHeap === true))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [heapish]);

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="space-y-4 p-6">
        <div className="space-y-3">
          <h1 className="text-xl font-bold leading-tight">{problem.title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={cn('capitalize', DIFFICULTY_STYLES[problem.difficulty])}
            >
              {problem.difficulty}
            </Badge>
            {!hidePattern && (
              <>
                <Badge variant="secondary">{humanize(problem.topic)}</Badge>
                <Badge
                  variant="outline"
                  className="border-primary/40 bg-primary/10 text-primary"
                >
                  {humanize(problem.pattern)}
                </Badge>
                {/* Same visibility as the topic badge: never in a mock, and
                    only after the first submit when the topic is hidden. */}
                {shape && (
                  <Link
                    to={patternHref(shape.id)}
                    className="tap-link text-xs text-primary underline-offset-4 hover:underline"
                    title={`The code shape of ${shape.title}`}
                  >
                    Pattern shape →
                  </Link>
                )}
              </>
            )}
            {/*
              READ-ONLY on the solve surface, and that is the design rather than
              an omission. A problem's language is baked into its reference
              solution and every `expected` value the sandbox derived from it, so
              there is nothing here to switch — a control would imply the problem
              could be re-served in another language, which it cannot. The
              picker lives next to topic/difficulty, where the choice actually
              takes effect: on what gets generated NEXT.
            */}
            <Badge
              variant="outline"
              className="border-sky-500/30 bg-sky-500/15 text-sky-400"
              title="Problems are generated per language — switch languages from the toolbar"
            >
              {LANGUAGE_META[problem.language].displayName}
            </Badge>
          </div>
        </div>

        <article className="prose-cg">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{problem.prompt}</ReactMarkdown>
        </article>

        {heapish && minHeap && (
          <p className="text-xs text-muted-foreground">{MINHEAP_HINT}</p>
        )}

        {examples.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              Examples
            </h2>
            {examples.map((ex, i) => (
              <div
                key={i}
                className="rounded-lg border border-border bg-muted/20 p-3 text-sm"
              >
                <div className="mb-1 text-xs font-semibold text-muted-foreground">
                  Example {i + 1}
                </div>
                <dl className="space-y-1 font-mono text-[13px]">
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-muted-foreground">Input:</dt>
                    <dd className="whitespace-pre-wrap break-all">{ex.input}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 text-muted-foreground">Output:</dt>
                    <dd className="whitespace-pre-wrap break-all">{ex.output}</dd>
                  </div>
                  {ex.explanation && (
                    <div className="flex gap-2 pt-1 font-sans text-[13px] text-muted-foreground">
                      <dt className="shrink-0">Explanation:</dt>
                      <dd>{ex.explanation}</dd>
                    </div>
                  )}
                </dl>
              </div>
            ))}
          </section>
        )}

        {problem.constraints.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              Constraints
            </h2>
            <ul className="space-y-1 text-sm">
              {problem.constraints.map((c, i) => (
                <li key={i} className="flex gap-2">
                  <span className="text-muted-foreground">•</span>
                  <code className="font-mono text-[13px]">{c}</code>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {footer}
    </div>
  );
}
