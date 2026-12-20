# CodeSphere — High Performance Multi-Language Code Execution Platform

CodeSphere is a scalable, sandboxed code execution and REPL engine. It allows untrusted user-submitted code in Python and JavaScript to execute safely and efficiently using a dual execution architecture (REPL vs. Batch).

## AI Agent

Sign in and choose **AI Agent**. Describe a Python or JavaScript stdin/stdout task and add optional tests. Each case gets a fresh container. The server compares stdout after trimming trailing whitespace. A pass covers only the supplied and generated cases. Review the source, terminal, revision diff and complexity estimates.

```mermaid
flowchart LR
 Browser --> API
 API -->|manual REPL| WarmPool --> Docker
 API --> BullMQ --> LangGraph
 LangGraph --> Gemini
 LangGraph -->|fallback or explicit| Ollama
 LangGraph -->|checkpoints and retrieval| PostgreSQL
 LangGraph --> Tools
 MCP --> Tools
 Tools --> Redis
 API -->|manual batch| Redis
 Redis --> Worker --> Docker
 Worker --> PostgreSQL
 LangGraph --> PubSub --> WebSocket --> Browser
```

```mermaid
flowchart LR
 Analyse --> Plan
 Plan -->|needs context| Retrieve --> Generate
 Plan -->|self-contained| Generate
 Generate --> Tests --> Execute --> Evaluate
 Evaluate -->|failed within limits| Debug --> Execute
 Evaluate -->|passed or stopped| Finalize
```

The AI worker consumes BullMQ jobs separately from the Redis execution list. Each graph stage saves state and the next node in PostgreSQL. Infrastructure failures get three attempts with exponential backoff. Stable job keys allow resuming tests. Interrupted model requests can repeat. Models return JSON decisions such as `{"name":"list_workspace_files","args":{}}`. Zod checks the action and arguments. The workspace is one source file in run state. Neither the agent nor MCP container mounts the Docker socket.

### Configuration

Copy missing settings from [.env.example](.env.example) to the private root `.env`. Replace the example JWT secret. Restart API and worker together after changes.

- Set `GEMINI_API_KEY` and `GEMINI_MODEL` to a key and bare model ID enabled on your free-tier account. Set `OLLAMA_MODEL` to a pulled tag and run Ollama. Compose uses `OLLAMA_DOCKER_URL` and local processes use `OLLAMA_URL`. Ensure Docker can reach it. Empty model settings keep manual mode available.
- Gemini gets two transport attempts before local fallback. Selecting Ollama directly keeps generation local. Streams are parsed on the server. The browser receives activity and completed results. Cost uses reported token counts and USD per million tokens, defaulting to zero. Estimates exclude embeddings, incomplete requests and local compute.
- Agent environment settings limit fixes, calls, reported tokens, executions, wall time and concurrency per worker. Repeated code or three identical failures stop correction. The most successful tested revision is selected.
- Import reviewed files through **Import private documentation**. No directories are scanned. Filename and credential filters cannot detect every secret. Reimporting a filename replaces it. Keyword search works offline. For hybrid search set `EMBEDDING_MODEL` to a Gemini model supporting 1536 dimensions and reimport. Embedding sends documents and search queries to Gemini even with Ollama generation. Leave it blank for local retrieval. Excerpts can enter generation prompts.
- For Langfuse configure `AGENT_TRACE=true`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASEURL`. Find timings, usage, response types, tool names and failures by run UUID. Traces omit prompts, code and raw model outputs. PostgreSQL retains source, tests and events.

### MCP clients

For trusted local stdio, run `npm ci` and `npm run build` in backend. Use host-accessible database and Redis URLs and an account UUID from authenticated `GET /api/auth/me`. Keep the execution worker running.

```json
{"mcpServers":{"codesphere":{"command":"node","args":["/absolute/path/backend/dist/agent/mcp.js","--stdio"],"env":{"MCP_USER_ID":"YOUR-ACCOUNT-UUID"}}}}
```

Streamable HTTP accepts authenticated POST requests. Use the JWT from `POST /api/auth/login`. For remote access place an HTTPS reverse proxy in front of the loopback endpoint and configure `MCP_ORIGIN` for browser clients. Keep tokens private.

```json
{"mcpServers":{"codesphere":{"type":"http","url":"http://127.0.0.1:3002/mcp","headers":{"Authorization":"Bearer YOUR_JWT"}}}}
```

Discover tools with `tools/list`. Each account gets 20 tool calls per minute. Use `get_supported_languages`, submit `execute_code` with language, code and optional stdin, then poll `get_execution_result` with the id. For `run_test_suite` supply language, code and up to ten tests containing input and expected strings. Optional requestId UUIDs enable idempotency.

### Benchmarks and testing

Use a dedicated account and import reviewed CRC32 documentation. Run both workers and the API against the same services with matching provider configuration. In backend start with one problem to limit provider usage.

```powershell
$env:BENCH_OWNER = "YOUR-ACCOUNT-UUID"
$env:BENCH_MODELS = "0"
$env:BENCH_LANGUAGES = "python,javascript"
$env:BENCH_CONCURRENCY = "1"
$env:BENCH_FIXES = "2"
$env:BENCH_COUNT = "1"
$env:BENCH_OFFSET = "9"
npm run benchmark
```

Ten list transformations combine with ten tasks including frequency maps, inversions, dynamic programming and CRC32. Each prompt has five independent cases. Only task text enters the workflow. The evaluator grades first and selected revisions after completion. Compare direct generation, execution feedback and the additional retrieval-enabled arm for ten CRC32 problems. Match problem IDs and check retrieval events for document hits. For all 100 use offset 0 and count 100. Each evaluation replaces `benchmark-results.json` with rows and summaries and `benchmark-results.csv` with per-run observations.

Run `npm test` in backend. After building, `node test/integration.cjs` uses real sandbox images and simulated model responses. It requires disposable pgvector and Redis services with Compose defaults on loopback ports 55482 and 56382 and available ports 53001, 53002 and 51434. It creates test users and jobs.

---

## 🚀 Key Architecture & Dual Execution Mode

```
                          ┌──────────────────────────┐
                          │   React + Monaco Client  │
                          └─────────────┬────────────┘
                                        │
                                   HTTP / WS
                                        │
                          ┌─────────────▼────────────┐
                          │   Express API Gateway    │
                          └──────┬────────────┬──────┘
                                 │            │
              [REPL: Synchronous]│            │[Batch: Asynchronous]
                                 │            │
                    ┌────────────▼──┐      ┌──▼───────────┐
                    │ Warm Pool Mgr │      │  Redis Queue │
                    └──────┬────────┘      └──┬───────────┘
                           │                  │
               ┌───────────▼──────┐    ┌──────▼───────────┐
               │ Sandboxed Docker │    │   Worker Pool    │
               │ Ephemeral Exec   │    └──────┬───────────┘
               └──────────────────┘           │
                                       ┌──────▼───────────┐
                                       │ Sandboxed Docker │
                                       └──────────────────┘
```

### 1. REPL Mode (Synchronous, Low-Latency)
- **Target:** Interactive code snippets expecting <1s execution turnaround.
- **Warm Pool Strategy:** A `WarmPool` manager maintains a pool of pre-warmed, idle Docker containers (`sleep infinity`). Acquiring a container takes `<10ms` instead of standard Docker startup latency (`500ms–2s`).
- **Post-Execution Disposal:** After execution, the container is destroyed (never reused to guarantee security isolation). A new container is created asynchronously to replenish the pool.

### 2. Batch Mode (Asynchronous, Queued)
- **Target:** Longer-running scripts or batch jobs.
- **Queueing:** Submissions are pushed to a Redis FIFO queue via `LPUSH`. The API responds immediately with `202 Accepted` and a `jobId`.
- **At-Least-Once Delivery:** Workers retrieve jobs using `BRPOPLPUSH` into a processing list while setting a visibility timeout lock in Redis. If a worker process crashes mid-execution, the lock expires, and a background recovery sweep re-queues the orphaned job.
- **Idempotent Completion:** Before writing results to PostgreSQL, workers check `jobHasResult(jobId)` to prevent duplicate execution side-effects.
- **Live Push Updates:** Upon job completion, workers publish events via Redis Pub/Sub, which are broadcast to connected clients via WebSockets.

---

## 🔒 Sandboxing & Security Layer

Every execution runs inside an isolated Docker container with the following cgroup & security flags:

- **No Network Access (`--network none`)**: Prevents outbound requests, data exfiltration, or port scanning.
- **Memory Limit (`--memory 128m`)**: Prevents memory exhaustion attacks. OOM kills are captured and surfaced as "Memory limit exceeded".
- **CPU Quota (`--cpus 0.5`)**: Prevents CPU starvation and crypto-mining abuse.
- **PID Limit (`--pids-limit 50`)**: Prevents fork bombs (`:(){ :|:& };:`).
- **Capability Dropping (`--cap-drop ALL`)**: Drops all Linux kernel capabilities.
- **No Privilege Escalation (`--security-opt no-new-privileges`)**: Prevents setuid binary abuse.
- **Non-Root Execution (`User sandbox`)**: Containers run under an unprivileged `sandbox` user (UID 999).
- **Read-Only Root Filesystem**: Root FS is read-only; only `/tmp/code` (tmpfs) is mounted for write.

> **Honest Security Disclaimer / Known Limitation:**
> Docker containers share the host Linux kernel via namespaces and cgroups. While hardened with capability dropping and resource limits, this is **not** hardware-level virtualization. Container escapes via zero-day kernel vulnerabilities remain possible. In production systems like Judge0 or AWS Lambda, microVM technologies (e.g., Firecracker or gVisor) are used to provide virtualized boundary isolation.

---

## 📦 Extensibility (Language Strategy Pattern)

Adding support for a new language (e.g., Go, C++) requires only two steps:
1. Adding a Dockerfile in `sandbox-images/<lang>`
2. Adding a `LanguageConfig` entry in `backend/src/execution/language-runner.ts`

No modification of execution pipeline logic is required.

---

## 🛠️ Local Setup & Running via Docker Compose

### Prerequisites
- Docker & Docker Compose
- Node.js 22+ (optional, for running without Docker)

### Step 1: Clone & Configure
```bash
# Fresh checkouts only. Preserve any existing .env.
cp .env.example .env
```

### Step 2: Build Sandbox Base Images
```bash
docker build -t codesphere-sandbox-python ./sandbox-images/python
docker build -t codesphere-sandbox-javascript ./sandbox-images/javascript
```

### Step 3: Start Stack
```bash
docker compose up --build
```

The API applies migrations automatically. Back up existing PostgreSQL data before changing images and verify the major version matches pgvector on PostgreSQL 15. Compose overrides host database and Redis URLs inside containers.

Access the UI at: `http://localhost:3000`  
Access the Backend API at: `http://localhost:3001`

---

## 📋 Interview Defense Checklist

1. **Why single execution endpoint with mode flag vs two endpoints?**
   - Single clean REST interface (`/api/execute` with `{ mode: "repl" | "batch" }`). The payload payload contract is identical, maintaining a cohesive domain model.
2. **Why destroy containers after REPL execution instead of reusing?**
   - Security. A previous snippet could write malicious hidden state or pollute memory. Ephemeral containers ensure strict isolation guarantees.
3. **How does BRPOPLPUSH prevent job loss?**
   - Standard `BRPOP` removes the job immediately. If worker dies, job is lost. `BRPOPLPUSH` atomically pushes job to a `processing` queue, keeping state in Redis until explicit worker ACK.
