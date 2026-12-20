import { Router, Response } from 'express';
import { authenticateJwt, AuthenticatedRequest } from '../middleware/auth.middleware';
import { submit } from './queue';
import { models } from './model';
import { query, queryOne } from '../db/client';
import { redis } from '../db/redis.client';
import { ingest } from './rag';
import { z } from 'zod';
const router = Router();
router.use(authenticateJwt);
function handle(fn: (user: string, r: AuthenticatedRequest) => Promise<unknown>) {
  return async (r: AuthenticatedRequest, res: Response) => {
    try {
      const data = await fn(r.user!.userId, r);
      if (!data) res.sendStatus(404);
      else res.json(data);
    } catch (e) {
      if (e instanceof z.ZodError)
        res.status(400).json({ error: 'Check your input and model selection' });
      else res.status(503).json({ error: 'Agent service unavailable' });
    }
  };
}
router.get(
  '/',
  handle(async (owner) => ({
    models: models.map((m) => m.provider + ' / ' + m.model),
    runs: await query(
      "SELECT id,status,state->>'task' AS task,created FROM agent_runs WHERE owner=$1 ORDER BY created DESC LIMIT 50",
      [owner],
    ),
  })),
);
router.post(
  '/',
  handle((owner, r) => submit(owner, r.body)),
);
router.post(
  '/documents',
  handle((owner, r) => ingest(owner, r.body)),
);
router.get(
  '/:id',
  handle(async (owner, r) => {
    const id = z.string().uuid().parse(r.params.id);
    const row = await queryOne('SELECT id,status,state FROM agent_runs WHERE owner=$1 AND id=$2', [
      owner,
      id,
    ]);
    if (row)
      row.events = await query('SELECT seq,created,event FROM agent_events WHERE run=$1 ORDER BY seq', [
        id,
      ]);
    return row;
  }),
);
router.delete(
  '/:id',
  handle(async (owner, r) => {
    const row = await queryOne(
      "UPDATE agent_runs SET status='cancelled',updated=now() WHERE owner=$1 AND id=$2 AND status IN ('queued','running') RETURNING id",
      [owner, z.string().uuid().parse(r.params.id)],
    );
    if (row) await redis.set('cancel:' + row.id, '1', 'EX', 86400);
    return row;
  }),
);
export default router;
