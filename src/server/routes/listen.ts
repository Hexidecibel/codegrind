// =============================================================================
// routes/listen — the Listen drill (practice out loud, chosen help level)
// =============================================================================
//   POST /api/listen/hint     {sessionId?, cardId?, title?, transcript, variants?, thinking?, level 1-5, pick?, prior?, live?}
//                             ONE small model call, user-initiated
//   POST /api/listen/extract  {sessionId?, transcript, cards?, live?}     ONE small model call: problems + follow-ups
//   POST /api/listen/reveal   {sessionId?, cardId?, transcript, pick, approach?}   level 0, cached primer, $0
//   GET  /api/listen/history  recent sessions                             free
//   GET  /api/listen/estimate cost of one hint / one extraction: the recent
//                             ACTUAL average from the ledger, else a shape guess   free

import { Hono, type Context } from 'hono';
import { ListenError, extract, hint, history, reveal } from '../services/listen.service.js';
import { SMALL_CALL_SHAPES, recentAvgCostUsd, smallCallEstimateUsd } from '../services/ai-usage.service.js';
import { errorBody } from '../services/explain.service.js';

export const listenRoutes = new Hono();

function fail(c: Context, tag: string, err: unknown) {
  if (err instanceof ListenError) return c.json({ error: err.message }, err.status);
  return c.json(errorBody(tag, err), tag === 'listen-hint' || tag === 'listen-extract' ? 502 : 500);
}

const body = async (c: Context) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

listenRoutes.post('/listen/hint', async (c) => {
  try {
    return c.json(await hint(await body(c)));
  } catch (err) {
    return fail(c, 'listen-hint', err);
  }
});

listenRoutes.post('/listen/extract', async (c) => {
  try {
    return c.json(await extract(await body(c)));
  } catch (err) {
    return fail(c, 'listen-extract', err);
  }
});

listenRoutes.post('/listen/reveal', async (c) => {
  try {
    return c.json(reveal(await body(c)));
  } catch (err) {
    return fail(c, 'listen-reveal', err);
  }
});

listenRoutes.get('/listen/history', (c) => {
  try {
    return c.json({ sessions: history() });
  } catch (err) {
    return fail(c, 'listen-history', err);
  }
});

listenRoutes.get('/listen/estimate', (c) => {
  const hintActual = recentAvgCostUsd('emit_listen_hint');
  const extractActual = recentAvgCostUsd('emit_listen_extract');
  return c.json({
    hintEstimateUsd: hintActual ?? smallCallEstimateUsd(SMALL_CALL_SHAPES.listenHint),
    extractEstimateUsd: extractActual ?? smallCallEstimateUsd(SMALL_CALL_SHAPES.listenExtract),
    /** True when the number is an average of recent recorded calls, not a guess. */
    hintFromLedger: hintActual !== null,
    extractFromLedger: extractActual !== null,
  });
});
