import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { submit } from './queue';
import { queryOne } from '../db/client';
import { invoke, tools } from './tools';
import { problems } from './dataset';
import { limits, initial } from './workflow';
import { models } from './model';
import { z } from 'zod';

const env = process.env;
const rows: Record<string, string | number | boolean>[] = [];
function exportResults() {
  const summaries = [];
  for (const key of new Set(rows.map((r) => r.group))) {
    const group = rows.filter((r) => r.group === key);
    const total = (field: string) => group.reduce((s, r) => s + Number(r[field]), 0);
    const mean = (field: string) => total(field) / group.length;
    const errors = group.filter((r) => !r.first);
    summaries.push({
      key,
      count: group.length,
      first: mean('first'),
      final: mean('final'),
      selfCorrection: errors.length ? errors.filter((r) => r.final).length / errors.length : null,
      iterations: mean('iterations'),
      syntax: mean('syntax'),
      runtime: mean('runtime'),
      executionMs: mean('executionMs'),
      endToEndMs: mean('elapsed'),
      tokens: mean('tokens'),
      costPerSuccess: total('final') ? total('cost') / total('final') : null,
    });
  }
  writeFileSync('benchmark-results.json', JSON.stringify({ rows, summaries }, null, 2));
  const csv = (arr: typeof rows) =>
    [
      Object.keys(arr[0]).join(','),
      ...arr.map((row) =>
        Object.values(row)
          .map((x) => JSON.stringify(x))
          .join(','),
      ),
    ].join('\n');
  writeFileSync('benchmark-results.csv', csv(rows));
}
async function main() {
  const owner = z.string().uuid().parse(env.BENCH_OWNER);
  const fixes = z.coerce
    .number()
    .int()
    .min(0)
    .max(limits.fixes)
    .parse(env.BENCH_FIXES ?? limits.fixes);
  const count = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(env.BENCH_COUNT ?? 100);
  const jobs: Array<() => Promise<void>> = [];
  for (const model of (env.BENCH_MODELS || '0').split(',').map(Number))
    for (const language of (env.BENCH_LANGUAGES || 'python').split(','))
      for (const p of problems.slice(
        Number(env.BENCH_OFFSET || 0),
        Number(env.BENCH_OFFSET || 0) + count,
      ))
        for (const mode of p.docs ? ['single', 'agent', 'rag'] : ['single', 'agent']) {
          jobs.push(async () => {
            const start = Date.now();
            const { id } = await submit(
              owner,
              { language, task: p.task, model, requestId: randomUUID() },
              { single: mode === 'single', fixes, rag: mode === 'rag' },
            );
            let row;
            do {
              await sleep(1000);
              row = await queryOne('SELECT status,state FROM agent_runs WHERE id=$1', [id]);
              if (Date.now() - start > limits.ms * 3) throw Error('Benchmark queue timeout');
            } while (['queued', 'running'].includes(row.status));
            if (row.status === 'error') throw Error('Infrastructure error: ' + id);
            const s: ReturnType<typeof initial> = row.state;
            const elapsed = Date.now() - start;
            // No independent input or expected output enters the workflow or a live run.
            async function evaluate(index: number) {
              const code = s.revisions[index]?.code;
              if (!code) return [];
              return tools.run_test_suite.output.parse(
                await invoke({ owner }, 'run_test_suite', { language, code, tests: p.tests }),
              ).results;
            }
            const first = await evaluate(0),
              final = s.best ? await evaluate(s.best) : first;
            const ok = (list: typeof first) => list.length > 0 && list.every((t) => t.passed);
            rows.push({
              group: [models[model].model, language, mode].join('/'),
              problem: p.id,
              difficulty: p.difficulty,
              retrieved: s.context.length,
              run: id,
              first: ok(first),
              final: ok(final),
              iterations: s.iterations,
              syntax: final.some((t) => t.failure === 'syntax'),
              runtime: final.some((t) => t.failure === 'runtime'),
              executionMs: final.reduce((n, t) => n + (t.executionTimeMs ?? 0), 0) / (final.length || 1),
              elapsed,
              tokens: s.input + s.output,
              cost: s.cost,
            });
            exportResults();
          });
        }
  const concurrency = z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .parse(env.BENCH_CONCURRENCY ?? 1);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (jobs.length) await jobs.shift()!();
    }),
  );
}
main()
  .then(() => process.exit(0))
  .catch(() => {
    console.error(
      'Benchmark stopped. Check account, worker and provider settings. Completed rows are retained.',
    );
    process.exit(1);
  });
