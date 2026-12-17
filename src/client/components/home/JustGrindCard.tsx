// =============================================================================
// JustGrindCard — "what should I be doing now?" in one button
// =============================================================================
// Opens /grind?just=1: a short guided session (2 fresh mediums from different
// Grinding patterns, an easy from what you are Learning, a due review), no
// hints, predict first, then a done-for-today card. The filter line links to
// Settings, where the patterns and difficulties are chosen.

import { Link } from 'react-router-dom';
import { Play, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/client/components/ui/button';
import { CARD } from '@/client/components/home/HomeCard';
import { cn } from '@/lib/utils';

export function JustGrindCard({ summary, className }: { summary?: string | null; className?: string }) {
  return (
    <section aria-label="Just grind" className={cn(CARD, 'border-primary/40 bg-primary/5', className)}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-base font-semibold">Not sure what to do? Just grind.</h2>
          <p className="text-xs text-muted-foreground">
            2 fresh mediums, an easy from what you are learning, and a review. About 45 minutes.
          </p>
        </div>
        <Button asChild size="lg" className="gap-2">
          <Link to="/grind?just=1">
            <Play className="h-5 w-5" /> Just grind
          </Link>
        </Button>
      </div>
      {summary && (
        <Link
          to="/settings#patterns"
          className="tap-link mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <SlidersHorizontal className="h-3 w-3" /> {summary} · adjust
        </Link>
      )}
    </section>
  );
}
