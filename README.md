# CodeSphere

CodeSphere is a sandboxed code runner and AI coding workspace for Python 3.11 and JavaScript on Node.js 20. Run a snippet yourself, queue a batch job, or describe a program and let the AI agent generate, test, and correct it using real Docker execution results.

| Mode | What you do | What CodeSphere returns |
| --- | --- | --- |
| **Manual REPL** | Write a short program in Monaco and run it | Output and execution details in the HTTP response |
| **Manual batch** | Submit a program to the execution queue | A job ID, saved results, and a live completion update |
| **AI Agent** | Describe a single-file stdin/stdout program and optionally supply test cases | Generated source, actual versus expected output, activity, revision diffs, and a final test verdict |
| **MCP** | Call CodeSphere from a compatible client | Run code, execute test suites, look up results, and discover available runtimes |

## Quick start

Use Docker Desktop or Docker Engine with Docker Compose and Linux containers. Node.js 22 is also needed for the local test runner, benchmark runner, and stdio MCP server.

On a fresh checkout, copy [`.env.example`](.env.example) to `.env` and replace the example `JWT_SECRET` with a strong random value. Preserve an existing `.env` and add missing settings as needed. Gemini and Ollama are optional for manual mode.

```powershell
Copy-Item .env.example .env
docker build -t codesphere-sandbox-python ./sandbox-images/python
docker build -t codesphere-sandbox-javascript ./sandbox-images/javascript
docker compose up --build -d
docker compose ps
```

Open [http://localhost:3000](http://localhost:3000), create an account, and sign in. The backend applies the SQL migrations on startup. PostgreSQL uses the `pgdata` volume and runs PostgreSQL 15 with pgvector. If upgrading an existing database, back it up and check that its PostgreSQL major version matches.

| Service | Default host address | Port override in `.env` |
| --- | --- | --- |
| Frontend | `http://localhost:3000` | `WEB_PORT` |
| Backend health | `http://localhost:3001/health` | `API_PORT` |
| MCP HTTP | `http://localhost:3002/mcp` | `MCP_PORT` |
| PostgreSQL | `127.0.0.1:5432` | `PG_PORT` |
| Redis | `127.0.0.1:6379` | `REDIS_PORT` |

If the UI does not open, check the database and frontend status first.

```powershell
docker compose ps -a
docker compose logs --tail 100 postgres backend frontend
```

For example, if PostgreSQL and MCP's default ports are occupied, set `PG_PORT=55432` and `MCP_PORT=33002` in `.env`, then run `docker compose up -d`. These settings change the host mappings. Containers still connect to PostgreSQL and Redis using their Compose service names and internal ports. Host-side scripts and MCP clients need the mapped ports.

## Use the AI Agent

1. Configure Gemini, Ollama, or both in `.env`. Recreate the API and agent services after editing provider settings with `docker compose up -d backend agent`.
2. Sign in and choose **AI Agent**. Select a language and a model.
3. Describe the program, input format, expected output, and constraints. Add up to five custom stdin and expected-output pairs.
4. Start the run. Follow the activity timeline and inspect the final source, case results, and any correction diffs.

For a first task, ask for a program that reads two space-separated integers from stdin and prints their sum. Use `-2 7` as a custom input and `5` as the expected output.

The agent plans the implementation, optionally retrieves documentation, generates source and tests, and runs each case in a fresh sandbox. The server checks the exit status and compares stdout after trimming trailing whitespace. Corrections use the same suite, so you can see whether a change fixes one case and breaks another. A pass covers the supplied and generated cases. The workspace displays the model's complexity estimates and the provider's reported token usage.

### Models and limits

| Setting | Purpose |
| --- | --- |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Enable Gemini with a model available to your account. The template uses `gemini-3.5-flash-lite`. |
| `OLLAMA_MODEL` | Enable a model already pulled into a running Ollama instance. With both providers configured, Gemini is listed first and can fall back to Ollama on provider failure. |
| `OLLAMA_DOCKER_URL`, `OLLAMA_URL` | Compose connects through `OLLAMA_DOCKER_URL`, which defaults to `http://host.docker.internal:11434`. Processes running directly on the host use `OLLAMA_URL`. |
| `GEMINI_INPUT_USD`, `GEMINI_OUTPUT_USD` | Optional USD rates per million tokens. Estimates cover reported generation usage and default to zero. |
| `AGENT_FIXES`, `AGENT_EXECUTIONS`, `AGENT_CALLS` | Default budgets of 3 corrections, 40 sandbox executions, and 32 decisions/actions per run. |
| `AGENT_TOKENS`, `AGENT_MS`, `LLM_TIMEOUT_MS`, `AGENT_CONCURRENCY` | Default token budget of 50,000, run budget of 10 minutes, provider request timeout of 90 seconds, and 2 concurrent runs per agent worker. |

Both providers stream JSON to the server. Zod validates the selected action and its arguments before the workflow can use it. The browser receives activity and completed outputs. Supply credentials in the ignored `.env` file.

### Documentation and tracing

Use **Import private documentation** to add reviewed text files under your account. Retrieval searches these imports by keyword. Set `EMBEDDING_MODEL` to a Gemini embedding model that supports 1,536 dimensions and reimport the files to enable vector and hybrid search. Embedding sends document chunks and queries to Gemini. Retrieved excerpts can also enter the selected generation provider's prompt. Leave the embedding model blank to keep retrieval on PostgreSQL.

Set `AGENT_TRACE=true`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and `LANGFUSE_BASEURL` to enable Langfuse. Search by the run UUID to see timings, token usage, tool activity, and failure categories. The tracing adapter omits raw prompts, code, and model outputs. PostgreSQL retains run content for the authenticated workspace.

## Architecture

```mermaid
flowchart LR
    UI["React and Monaco"] --> Proxy["Nginx"]
    Proxy -->|HTTP and WebSocket| API["Express API"]
    API -->|Manual REPL| Pool["Warm pool"]
    Pool --> Sandbox["Python or JavaScript sandbox"]
    API -->|Manual batch| ExecQueue["Redis execution queue"]
    API -->|AI run| AgentQueue["BullMQ agent queue"]
    AgentQueue --> Agent["LangGraph agent worker"]
    Agent --> Models["Gemini and Ollama"]
    Agent --> Tools["Shared execution tools"]
    MCP["MCP clients"] --> Tools
    Tools --> ExecQueue
    ExecQueue --> Worker["Sandbox worker"]
    Worker --> Sandbox
    API --> DB[("PostgreSQL and pgvector")]
    Agent --> DB
    Worker --> DB
    Agent --> Events["Redis Pub/Sub"]
    Worker --> Events
    Events --> API
```

- **Execution.** Nginx serves the UI and proxies the API and WebSocket. Express handles accounts, job requests, and synchronous execution. The execution worker processes manual batch jobs, agent tests, and MCP jobs through the same Redis queue.
- **Agent recovery.** BullMQ schedules workflows. PostgreSQL saves the latest checkpoint and next graph stage. Infrastructure failures can trigger up to three worker attempts with exponential backoff. Program failures go through the correction loop. Retries can repeat an interrupted model request.
- **Sandboxing.** Programs run with a non-root user, no network, a read-only root filesystem, a writable tmpfs, dropped capabilities, and CPU, memory, and process limits. Each run uses a disposable container. The execution services manage Docker through its socket. The agent and MCP services submit jobs without mounting that socket.
- **Live activity.** Redis Pub/Sub carries job completion and agent updates. The AI workspace can reload the persisted timeline and revisions through the API after reconnecting.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the pre-AI versus current design, the graph lifecycle, APIs, data model, process boundaries, and a source-code map.

## MCP clients

The server exposes `execute_code`, `run_test_suite`, `get_execution_result`, and `get_supported_languages`. `execute_code` returns a job ID for later lookup. `run_test_suite` accepts up to ten tests, each with an `input` and `expected` string. Both transports limit tool calls to 20 per account per minute.

**Streamable HTTP.** Send the JWT from `POST /api/auth/login` as a bearer token. Use the host port configured by `MCP_PORT`. The server checks `MCP_ORIGIN` when a browser client supplies an origin.

```json
{
  "mcpServers": {
    "codesphere": {
      "type": "http",
      "url": "http://127.0.0.1:3002/mcp",
      "headers": { "Authorization": "Bearer YOUR_JWT" }
    }
  }
}
```

**Local stdio.** Run `npm ci` and `npm run build` in `backend` and keep the execution worker running. Configure the client to start `node <absolute-path>/backend/dist/agent/mcp.js --stdio`. Give it `MCP_USER_ID` from the authenticated `GET /api/auth/me` response and host-accessible `DATABASE_URL` and `REDIS_URL` settings.

## Tests and benchmark

From `backend`, run `npm ci` and `npm test`. The Docker integration harness at [backend/test/integration.cjs](backend/test/integration.cjs) uses simulated model responses and real Docker runs. Build the backend first with `npm run build`. The harness expects disposable PostgreSQL with pgvector on loopback port `55482` and Redis on `56382`, both with Compose defaults. It starts its own processes on ports `53001`, `53002`, and `51434`.

The benchmark contains **100 programming problems and 500 independently computed cases**. It compares direct generation, iterative correction, and retrieval-assisted correction on the 10 CRC32 problems. It evaluates first and selected final revisions after the agent completes. The runner exports `benchmark-results.json` and `benchmark-results.csv` with observed outcomes, iterations, latency, reported tokens, and cost estimates.

To try one CRC32 problem with a dedicated account, import reviewed CRC32 documentation through the workspace. Run both workers and the API against the same database and queue. Use matching provider settings and host-accessible database and Redis URLs when running the benchmark from your terminal.

```powershell
Set-Location backend
$env:BENCH_OWNER = "YOUR-ACCOUNT-UUID"
$env:BENCH_MODELS = "0"
$env:BENCH_LANGUAGES = "python"
$env:BENCH_CONCURRENCY = "1"
$env:BENCH_FIXES = "2"
$env:BENCH_COUNT = "1"
$env:BENCH_OFFSET = "9"
npm run benchmark
```

The live Gemini smoke test passed six runs of a Python addition program across five distinct inputs. A Docker integration fixture verified that the agent could correct an intentionally wrong implementation using execution feedback. The full benchmark, live Ollama fallback, live vector embedding, and Langfuse export remain unverified.
