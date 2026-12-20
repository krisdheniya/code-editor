import test from 'node:test';
import assert from 'node:assert/strict';
import { decode, decision, models, request } from '../src/agent/model';
import { problems } from '../src/agent/dataset';
import { document } from '../src/agent/rag';
test('100 distinct prompts and independent edge cases', () => {
  assert.equal(new Set(problems.map((x) => x.task)).size, 100);
  assert.ok(problems.every((x) => x.tests.length === 5));
  assert.equal(problems[0].tests[0].expected, '0');
  assert.equal(problems[9].tests[0].expected, '223132457');
});
test('reject traversal, environment files and credential-like data', () => {
  for (const source of ['../file.md', '.env', 'token.txt', 'secret.ts', 'env.json'])
    assert.equal(document.safeParse({ source, content: 'ok' }).success, false);
  assert.equal(document.safeParse({ source: 'readme.md', content: 'password = bad' }).success, false);
  assert.ok(document.safeParse({ source: 'utils.ts', content: 'export const sum = 0' }).success);
});
test('Gemini streaming joins fragments and excludes private parts', async () => {
  const row = (text: string) =>
    'data: ' +
    JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: 'omit' }, { text }] } }],
      usageMetadata: { promptTokenCount: 10, totalTokenCount: 17 },
    }) +
    '\n\n';
  const r = await decode(new Response(row('{"name":"finish",') + row('"args":{}}')), () => {});
  assert.equal(r.output, 7);
  assert.equal(r.call?.name, 'finish');
});
test('Ollama malformed output is billed but cannot dispatch', async () => {
  const r = await decode(
    new Response(JSON.stringify({ response: 'oops', prompt_eval_count: 3, eval_count: 1 })),
    () => {},
  );
  assert.equal(r.input, 3);
  assert.equal(r.call, undefined);
  assert.equal(decision.safeParse({ name: 'finish', args: [], extra: true }).success, false);
});
test('Gemini errors retry then fall back to Ollama JSON', async (t) => {
  const previous = models.splice(0);
  models.push(
    { provider: 'gemini', model: 'primary', input: 0, output: 0 },
    { provider: 'ollama', model: 'local', input: 0, output: 0 },
  );
  t.after(() => {
    models.splice(0, models.length, ...previous);
  });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    attempts++;
    const body = JSON.parse(String(init.body));
    assert.equal(body.tools, undefined);
    if (url.includes('googleapis')) return new Response(null, { status: 429 });
    return new Response(
      JSON.stringify({ response: '{"name":"finish","args":{}}', prompt_eval_count: 12, eval_count: 3 }),
    );
  });
  const r = await request(0, 'sample', 512, new AbortController().signal, () => {});
  assert.equal(attempts, 3);
  assert.equal(r.provider, 'ollama');
  assert.equal(r.call?.name, 'finish');
});
