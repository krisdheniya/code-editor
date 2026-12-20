import { createHash } from 'crypto';
import { z } from 'zod';
import { queryOne } from '../db/client';
import { enqueueJob } from '../queue/producer';
import { getJobById } from '../services/job.service';
import { getSupportedLanguages } from '../execution/language-runner';
import { executeSchema } from '../schemas/execute.schema';
import { setTimeout as sleep } from 'node:timers/promises';
import { redis } from '../db/redis.client';
export const sample = z.object({ input: z.string().max(8192), expected: z.string().max(8192) }).strict();
const base = executeSchema.pick({ language: true, code: true });
const result = z.object({
  id: z.string().uuid(),
  status: z.string(),
  stdout: z.string().nullable(),
  stderr: z.string().nullable(),
  exitCode: z.number().nullable(),
  executionTimeMs: z.number().nullable(),
});
export const tested = result.extend({ ...sample.shape, passed: z.boolean(), failure: z.string() });
export const tools = {
  execute_code: {
    description: 'Queue a sandbox program and return its job id',
    input: base
      .extend({ stdin: z.string().max(8192).optional(), requestId: z.string().uuid().optional() })
      .strict(),
    output: z.object({ id: z.string().uuid() }),
  },
  run_test_suite: {
    description: 'Run isolated stdin cases and compare stdout, ignoring trailing whitespace',
    input: base
      .extend({ tests: z.array(sample).min(1).max(10), requestId: z.string().uuid().optional() })
      .strict(),
    output: z.object({ results: z.array(tested) }),
  },
  get_execution_result: {
    description: 'Fetch an owned execution by id',
    input: z.object({ id: z.string().uuid() }).strict(),
    output: result,
  },
  get_supported_languages: {
    description: 'List sandbox runtimes',
    input: z.object({}).strict(),
    output: z.object({ languages: z.array(z.string()) }),
  },
};
export type Tool = keyof typeof tools;
export type Scope = { owner: string; run?: string; key?: string; check?: () => Promise<void> };
export async function invoke(scope: Scope, name: Tool, args: unknown) {
  const { owner, run } = scope;
  const spec = tools[name],
    a = spec.input.parse(args);
  async function read(id: string) {
    if (
      run &&
      !(await queryOne(
        "SELECT 1 FROM jobs WHERE id=$1 AND user_id=$2 AND split_part(request_key,':',1)=$3",
        [id, owner, run],
      ))
    )
      throw Error('Unknown job');
    const j = await getJobById(id, owner);
    if (!j) throw Error('Unknown job');
    return result.parse(j);
  }
  async function submit(stdin: string, i: number): Promise<string> {
    await scope.check?.();
    if (!('code' in a)) throw Error('Missing code');
    const { language, code, requestId } = base.extend({ requestId: z.string().optional() }).parse(a);
    const key = scope.key ?? requestId;
    const request = key ? [run ?? 'mcp', key, i].join(':') : null;
    const digest = createHash('sha256').update(stdin).digest('hex');
    const row = await queryOne(
      `INSERT INTO jobs(user_id,language,code,mode,request_key,stdin_hash) VALUES($1,$2,$3,'batch',$4,$5)
 ON CONFLICT(user_id,request_key) DO UPDATE SET request_key=excluded.request_key RETURNING id,status,language,code,stdin_hash,exit_code`,
      [owner, language, code, request, digest],
    );
    if (row.stdin_hash !== digest || row.code !== code || row.language !== language)
      throw Error('Request conflict');
    if (run && row.exit_code === -1 && request) {
      // Infrastructure failures have no program result. Keep the failed job for audit and retry on BullMQ redelivery.
      await queryOne('UPDATE jobs SET request_key=NULL WHERE id=$1 AND exit_code=-1 RETURNING id', [
        row.id,
      ]);
      return submit(stdin, i);
    }
    if (row.status === 'queued' && (await redis.set('dispatch:' + row.id, '1', 'EX', 30, 'NX'))) {
      try {
        await enqueueJob({
          jobId: row.id,
          userId: owner,
          language,
          code,
          stdin,
          runId: run,
          attemptId: row.id + '-1',
        });
      } catch (e) {
        await redis.del('dispatch:' + row.id);
        throw e;
      }
    }
    return row.id;
  }
  switch (name) {
    case 'get_supported_languages':
      return tools[name].output.parse({
        languages: getSupportedLanguages().map((l) =>
          l === 'python' ? 'python 3.11' : 'javascript Node 20',
        ),
      });
    case 'get_execution_result':
      return read(tools[name].input.parse(a).id);
    case 'execute_code':
      return tools[name].output.parse({ id: await submit(tools[name].input.parse(a).stdin ?? '', 0) });
    case 'run_test_suite': {
      const results = [];
      for (const [i, t] of tools[name].input.parse(a).tests.entries()) {
        const id = await submit(t.input, i),
          start = Date.now();
        let j = await read(id);
        while (['running', 'queued'].includes(j.status)) {
          if (Date.now() - start > 90000) throw Error('Worker timeout');
          await sleep(350);
          await scope.check?.();
          j = await read(id);
        }
        if (j.exitCode === -1) throw Error('Sandbox unavailable');
        const failure =
          j.status === 'timed_out'
            ? 'timeout'
            : j.exitCode !== 0
              ? /SyntaxError/.test(j.stderr ?? '')
                ? 'syntax'
                : 'runtime'
              : j.stdout?.trimEnd() !== t.expected.trimEnd()
                ? 'mismatch'
                : '';
        results.push({ ...j, ...t, passed: !failure, failure });
      }
      return tools[name].output.parse({ results });
    }
  }
}
