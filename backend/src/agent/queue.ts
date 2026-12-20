import { Queue } from 'bullmq';
import { config } from '../config';
import { queryOne } from '../db/client';
import { initial, task } from './workflow';
export const connection = { url: config.redis.url };
export const queue = new Queue('agent', { connection });
export async function submit(
  owner: string,
  value: unknown,
  options: { single?: boolean; fixes?: number; rag?: boolean } = {},
) {
  const parsed = task.parse(value);
  const row = await queryOne(
    `INSERT INTO agent_runs(owner,request_id,state) VALUES($1,$2,$3)
 ON CONFLICT(owner,request_id) DO UPDATE SET request_id=excluded.request_id RETURNING id,status`,
    [
      owner,
      parsed.requestId,
      { ...initial(parsed), ...options, ...(options.single ? { next: 'generate' } : {}) },
    ],
  );
  if (row.status === 'queued')
    await queue.add(
      'solve',
      { id: row.id },
      {
        jobId: row.id,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  return row;
}
