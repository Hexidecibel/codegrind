// =============================================================================
// routes/listen — the Listen drill (practice out loud, chosen help level)
// =============================================================================
//   POST /api/listen/hint     {sessionId?, transcript, thinking?, level 1-5, pick?, prior?, live?}
//                             ONE small model call, user-initiated
//   POST /api/listen/reveal   {sessionId?, transcript, pick, approach?}   level 0, cached primer, $0
//   GET  /api/listen/history  recent sessions                             free
//   GET  /api/listen/estimate typical cost of one hint                    free

import { Hono, type Context } from 'hono';
import { ListenError, hint, history, reveal } from '../services/listen.service.js';
import { SMALL_CALL_SHAPES, smallCallEstimateUsd } from '../services/ai-usage.service.js';
import { errorBody } from '../services/explain.service.js';

export const listenRoutes = new Hono();

function fail(c: Context, tag: string, err: unknown) {
  if (err instanceof ListenError) return c.json({ error: err.message }, err.status);
  return c.json(errorBody(tag, err), tag === 'listen-hint' ? 502 : 500);
}

const body = async (c: Context) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

listenRoutes.post('/listen/hint', async (c) => {
  try {
    return c.json(await hint(await body(c)));
  } catch (err) {
    return fail(c, 'listen-hint', err);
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

listenRoutes.get('/listen/estimate', (c) => c.json({ hintEstimateUsd: smallCallEstimateUsd(SMALL_CALL_SHAPES.listenHint) }));
