import { useEffect, useState } from 'react';
import Editor, { DiffEditor } from '@monaco-editor/react';
import { apiClient as api } from '../api/client';
import './agent.css';
type Case = { input: string; expected: string };
type Result = Case & {
  passed: boolean;
  failure: string;
  stdout: string;
  stderr: string;
  executionTimeMs: number;
  id: string;
};
type Revision = { change: string; code: string; time: string; space: string; results: Result[] };
type Run = {
  id: string;
  status: string;
  events: { seq: string; created: string; event: { action: string } }[];
  state: {
    task: string;
    language: string;
    plan: string;
    iterations: number;
    input: number;
    output: number;
    cost: number;
    elapsed: number;
    reason: string;
    best?: number;
    revisions: Revision[];
    context: { source: string; part: number }[];
  };
};
export function Agent({ token }: { token: string }) {
  const [task, setTask] = useState(''),
    [language, lang] = useState('python'),
    [model, select] = useState(0);
  const [models, setModels] = useState<string[]>([]),
    [runs, history] = useState<{ id: string; status: string; task: string }[]>([]);
  const [cases, tests] = useState<Case[]>([]),
    [id, open] = useState(''),
    [run, update] = useState<Run>();
  const [rev, choose] = useState(-1),
    [diff, toggle] = useState(false),
    [message, show] = useState(''),
    [busy, wait] = useState(false),
    [live, stream] = useState('');
  function error() {
    show('Request failed. Check your session, input and server configuration.');
  }
  async function refresh() {
    try {
      const { data } = await api.get('/agent');
      setModels(data.models);
      history(data.runs);
    } catch {
      error();
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    update(undefined);
    choose(-1);
    stream('');
    if (!id) return;
    let closed = false,
      ws: WebSocket,
      retry: number,
      interval: number,
      loading = false;
    async function load() {
      if (loading || closed) return;
      loading = true;
      try {
        const { data } = await api.get<Run>('/agent/' + id);
        if (closed) return;
        update(data);
        stream('');
        if (!['queued', 'running'].includes(data.status)) {
          clearInterval(interval);
          void refresh();
        }
      } catch {
        error();
      } finally {
        loading = false;
      }
    }
    function connect() {
      if (closed) return;
      ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') +
          location.host +
          '/ws?token=' +
          encodeURIComponent(token),
      );
      ws.onopen = load;
      ws.onmessage = (e) => {
        const d = JSON.parse(e.data);
        if (d.type === 'agent' && d.id === id) {
          if (d.event.action.startsWith('Streaming')) stream(d.event.action);
          else void load();
        }
      };
      ws.onclose = () => {
        if (!closed) retry = window.setTimeout(connect, 2000);
      };
    }
    connect();
    void load();
    interval = window.setInterval(load, 3000);
    return () => {
      closed = true;
      ws.close();
      clearTimeout(retry);
      clearInterval(interval);
    };
  }, [id, token]);
  async function start() {
    wait(true);
    show('');
    try {
      const { data } = await api.post('/agent', {
        language,
        model,
        task,
        custom: cases,
        requestId: crypto.randomUUID(),
      });
      open(data.id);
      void refresh();
    } catch {
      error();
    } finally {
      wait(false);
    }
  }
  const s = run?.state,
    index = rev >= 0 ? rev : (s?.best ?? (s?.revisions.length ?? 0) - 1),
    r = s?.revisions[index];
  const active = run && ['running', 'queued'].includes(run.status);
  const passed = r?.results.filter((t) => t.passed).length ?? 0;
  return (
    <main className="agent">
      <aside>
        <h2>AI Agent</h2>
        <label>
          Task
          <textarea
            rows={6}
            value={task}
            maxLength={8000}
            placeholder="Describe the program, input format and expected output…"
            onChange={(e) => setTask(e.target.value)}
          />
        </label>
        <label>
          Language
          <select value={language} onChange={(e) => lang(e.target.value)}>
            <option value="python">Python 3.11</option>
            <option value="javascript">Node.js 20</option>
          </select>
        </label>
        <label>
          Model
          <select value={model} onChange={(e) => select(+e.target.value)}>
            {models.map((m, i) => (
              <option key={m} value={i}>
                {m}
              </option>
            ))}
          </select>
        </label>
        {!models.length && <p>Configure Gemini or Ollama in the server environment.</p>}
        {cases.map((c, i) => (
          <div key={i}>
            {(['input', 'expected'] as const).map((k) => (
              <textarea
                key={k}
                placeholder={k}
                aria-label={k}
                maxLength={8192}
                value={c[k]}
                onChange={(e) => tests(cases.map((t) => (t === c ? { ...t, [k]: e.target.value } : t)))}
              />
            ))}
            <button onClick={() => tests(cases.filter((t) => t !== c))}>Remove case</button>
          </div>
        ))}
        <button
          disabled={cases.length >= 5}
          onClick={() => tests([...cases, { input: '', expected: '' }])}
        >
          + Test case
        </button>
        <button className="start" disabled={busy || !task.trim() || !models.length} onClick={start}>
          Start run
        </button>
        {active && <button onClick={() => api.delete('/agent/' + id).catch(error)}>Cancel</button>}
        <details>
          <summary>Import private documentation</summary>
          <p>Choose a reviewed, secret-free file. Excerpts can be sent to the configured provider.</p>
          <input
            type="file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              if (f.size > 60000) return show('Choose a file under 60 KB');
              try {
                await api.post('/agent/documents', { source: f.name, content: await f.text() });
                show('Indexed ' + f.name);
              } catch {
                error();
              }
            }}
          />
        </details>
        <p role="status">{message}</p>
        <h3>Recent runs</h3>
        {runs.map((x) => (
          <button key={x.id} className="past" aria-pressed={x.id === id} onClick={() => open(x.id)}>
            {x.status} · {x.task.slice(0, 65)}
          </button>
        ))}
      </aside>
      <section>
        <h2>
          {run?.status ?? 'Implementation'} {s?.reason && ' · ' + s.reason}
        </h2>
        <p>{s?.task ?? 'Start a task or select a previous run to inspect its source and tests.'}</p>
        {s && (
          <p>
            {s.language} · {s.iterations} corrections · {((s.elapsed || 0) / 1000).toFixed(1)} s elapsed
            · {s.input + s.output} tokens · ${s.cost.toFixed(5)} estimated
          </p>
        )}
        {s?.revisions.map((v, i) => (
          <button key={i} title={v.change} aria-pressed={index === i} onClick={() => choose(i)}>
            v{i + 1}
            {s.best === i ? ' · final' : ''}
          </button>
        ))}
        {index > 0 && (
          <button onClick={() => toggle(!diff)}>{diff ? 'Source' : 'Compare previous'}</button>
        )}
        {r && (
          <p>
            {r.change} · Time {r.time} · Space {r.space}
          </p>
        )}
        {diff && index > 0 && s && r ? (
          <DiffEditor
            height="43vh"
            theme="vs-dark"
            language={s.language}
            original={s.revisions[index - 1].code}
            modified={r.code}
            options={{ readOnly: true }}
          />
        ) : (
          <Editor
            height="43vh"
            theme="vs-dark"
            language={s?.language ?? language}
            value={r?.code ?? ''}
            options={{ readOnly: true, minimap: { enabled: false } }}
          />
        )}
        <h3>Tests & terminal</h3>
        {r && (
          <p>
            {passed} passed · {r.results.length - passed} failed ·{' '}
            {s?.revisions.flatMap((v) => v.results).reduce((n, t) => n + t.executionTimeMs, 0)} ms
            sandbox total
          </p>
        )}
        {r?.results.map((t) => (
          <details key={t.id} open={!t.passed}>
            <summary>
              {t.failure || 'Passed'} · {t.executionTimeMs} ms
            </summary>
            <pre>
              stdin{'\n'}
              {t.input}
              {'\n'}expected{'\n'}
              {t.expected}
              {'\n'}stdout{'\n'}
              {t.stdout}
              {'\n'}stderr{'\n'}
              {t.stderr}
            </pre>
          </details>
        ))}
      </section>
      <aside>
        <h3>Activity</h3>
        {s?.plan && <p>{s.plan}</p>}
        {s?.context.map((h) => (
          <p key={h.source + h.part}>
            {h.source} · chunk {h.part}
          </p>
        ))}
        {live && <p>{live}…</p>}
        {run?.events
          .slice()
          .reverse()
          .map((e) => (
            <p key={e.seq}>
              <small>{new Date(e.created).toLocaleTimeString()}</small>
              <br />
              {e.event.action}
            </p>
          ))}
      </aside>
    </main>
  );
}
