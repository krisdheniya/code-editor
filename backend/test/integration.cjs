// Only connects to the disposable test project's loopback ports.
const { spawn, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const assert = require('node:assert/strict');
const sleep = require('node:timers/promises').setTimeout;
const env = {
  ...process.env,
  PORT: '53001',
  MCP_PORT: '53002',
  WARM_POOL_SIZE: '0',
  NODE_ENV: 'production',
  REDIS_URL: 'redis://127.0.0.1:56382',
  DATABASE_URL: 'postgresql://codesphere:codesphere@127.0.0.1:55482/codesphere',
  JWT_SECRET: 'isolated-development-test-only',
  GEMINI_API_KEY: '',
  OLLAMA_MODEL: 'fixture',
  OLLAMA_URL: 'http://127.0.0.1:51434',
  EMBEDDING_MODEL: '',
  AGENT_TRACE: 'false',
};
const live = process.argv.includes('--live-gemini');
if (live) {
  require('../dist/config');
  assert.ok(process.env.GEMINI_API_KEY && process.env.GEMINI_MODEL);
  env.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  env.GEMINI_MODEL = process.env.GEMINI_MODEL;
  env.OLLAMA_MODEL = '';
  env.AGENT_CALLS = '8';
  env.AGENT_MS = '150000';
}
const children = [];
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const prompt = JSON.parse(raw).prompt;
  const code = { code: 'print(0)', change: 'initial', time: 'O(1)', space: 'O(1)' };
  const args = prompt.includes('Stage: Summarize')
    ? { requirements: 'echo', edgeCases: 'zero' }
    : prompt.includes('Stage: Plan')
      ? { plan: 'echo', documentationQuery: 'echo' }
      : prompt.includes('Stage: Generate independent')
        ? { tests: [{ input: '42\n', expected: '42' }] }
        : prompt.includes('Stage: Correct')
          ? { ...code, change: 'Read input', code: 'print(input())' }
          : code;
  res.end(
    JSON.stringify({
      response: JSON.stringify({ name: 'finish', args }),
      prompt_eval_count: 20,
      eval_count: 10,
    }) + '\n',
  );
});
async function main() {
  execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/db/migrate.ts'], {
    env,
    stdio: 'inherit',
    timeout: 20000,
  });
  if (!live) server.listen(51434, '127.0.0.1');
  for (const file of ['index', 'worker', 'agent/worker', 'agent/mcp']) {
    const child = spawn(process.execPath, ['dist/' + file + '.js'], {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    child.stdout.on('data', (b) => {
      if (/"level":50/.test(String(b))) console.log(String(b).slice(-500));
    });
    children.push(child);
  }
  let token = '';
  async function api(path, body, method) {
    const res = await fetch('http://127.0.0.1:53001/api/' + path, {
      method: method || (body ? 'POST' : 'GET'),
      body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data).slice(0, 200));
    return data;
  }
  for (let i = 0; i < 40; i++) {
    try {
      await fetch('http://127.0.0.1:53001/health');
      break;
    } catch {
      await sleep(500);
    }
  }
  const user = { email: crypto.randomUUID() + '@example.org', password: 'Example323#' };
  const registered = await api('auth/register', user);
  token = (await api('auth/login', user)).token;
  await api('agent/documents', { source: 'echo.md', content: 'echo input unchanged' });
  const socket = new (require('ws'))('ws://127.0.0.1:53001/ws?token=' + token);
  const activity = [];
  socket.on('message', (raw) => activity.push(JSON.parse(raw)));
  await require('node:events').once(socket, 'open');
  const body = {
    task: 'echo stdin',
    ...(live
      ? {
          task: 'Read two space separated integers on one line from stdin. Print only their sum.',
          custom: [{ input: '-2 7\n', expected: '5' }],
        }
      : {}),
    language: 'python',
    ...(!live ? { custom: [{ input: '42\n', expected: '42' }] } : {}),
    requestId: crypto.randomUUID(),
    model: 0,
  };
  const { id } = await api('agent', body);
  assert.equal((await api('agent', body)).id, id);
  for (let i = 0; i < (live ? 320 : 100); i++) {
    await sleep(500);
    const { state, status, events } = await api('agent/' + id);
    if (i % 10 === 0) console.log(status, events.at(-1)?.event);
    if (!['queued', 'running'].includes(status)) {
      console.log(
        status,
        events.map((e) => e.event.action),
        state.revisions.map((r) => r.results),
      );
      assert.equal(status, 'passed');
      if (live) {
        assert.ok(state.input > 0);
        console.log('Gemini usage', state.input, state.output);
        socket.close();
        return;
      }
      assert.equal(state.revisions[0].results.length, 1);
      assert.equal(state.iterations, 1);
      assert.equal(state.context.length, 1);
      break;
    }
    if (i === (live ? 319 : 99)) throw Error('integration timed out');
  }
  assert.ok(activity.some((x) => x.type === 'agent' && x.id === id));
  socket.close();
  const batch = await api('execute', {
    mode: 'batch',
    language: 'javascript',
    code: 'console.log("queued")',
  });
  for (let i = 0; i < 40; i++) {
    const { job } = await api('jobs/' + batch.jobId);
    if (job.status === 'completed') {
      assert.equal(job.stdout.trim(), 'queued');
      break;
    }
    await sleep(300);
    if (i === 39) throw Error('batch failed');
  }
  const manual = await api('execute', {
    mode: 'repl',
    language: 'javascript',
    code: 'console.log(123)',
  });
  console.log(manual);
  assert.equal(manual.result.stdout.trim(), '123');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const {
    StreamableHTTPClientTransport,
  } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:53002/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  );
  assert.equal((await client.listTools()).tools.length, 4);
  const result = await client.callTool({
    name: 'run_test_suite',
    arguments: {
      language: 'javascript',
      code: "console.log(require('fs').readFileSync(0,'utf8'))",
      tests: [{ input: 'ok', expected: 'ok' }],
    },
  });
  assert.ok(result.structuredContent?.results[0].passed, JSON.stringify(result));
  const suite = await client.callTool({
    name: 'run_test_suite',
    arguments: {
      language: 'python',
      code: 'import os,sys\nif sys.stdin.read()=="bad": raise ValueError("invalid")\nprint(os.path.exists("marker"))\nopen("marker","w").close()',
      tests: [
        { input: 'bad', expected: '' },
        { input: '', expected: 'False' },
        { input: '', expected: 'False' },
      ],
    },
  });
  assert.deepEqual(
    suite.structuredContent?.results.map((t) => t.failure),
    ['runtime', '', ''],
  );
  await client.close();
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const local = new Client({ name: 'local', version: '1' });
  await local.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['dist/agent/mcp.js', '--stdio'],
      env: { ...env, MCP_USER_ID: registered.user.id },
    }),
  );
  try {
    assert.equal((await local.listTools()).tools.length, 4);
  } finally {
    await local.close();
  }
  const cancelled = await api('agent', { ...body, requestId: crypto.randomUUID() });
  await api('agent/' + cancelled.id, undefined, 'DELETE');
  await sleep(500);
  assert.equal((await api('agent/' + cancelled.id)).status, 'cancelled');
  const second = { ...user, email: crypto.randomUUID() + '@example.org' };
  await api('auth/register', second);
  token = (await api('auth/login', second)).token;
  await assert.rejects(api('agent/' + id));
  console.log('Integration passed');
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    server.close();
    for (const child of children) child.kill();
  });
