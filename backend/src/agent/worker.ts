import { Worker } from 'bullmq';
import { connection } from './queue';
import { run } from './workflow';
import { query } from '../db/client';
const worker = new Worker(
  'agent',
  async (job) => {
    try {
      await run(job.data.id);
    } catch (e) {
      await query('INSERT INTO agent_events(run,event) VALUES($1,$2)', [
        job.data.id,
        {
          action:
            job.attemptsMade >= 2
              ? 'Provider or infrastructure unavailable'
              : 'Retrying interrupted stage',
        },
      ]);
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await query(
          "UPDATE agent_runs SET status='error',updated=now() WHERE id=$1 AND status='running'",
          [job.data.id],
        );
      }
      throw Error('Agent infrastructure or provider failure');
    }
  },
  { connection, concurrency: Number(process.env.AGENT_CONCURRENCY || 2) },
);
worker.on('error', () => console.error('Agent queue unavailable'));
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => void worker.close().then(() => process.exit(0)));
