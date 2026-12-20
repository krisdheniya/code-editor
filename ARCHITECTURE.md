# CodeSphere architecture and AI integration

CodeSphere runs Python and JavaScript programs in Docker. The original application accepts source code directly and offers a synchronous runner and an asynchronous batch runner. The AI integration adds a second workspace where a user describes a program, provides optional examples, and asks an agent to generate, test, and correct an implementation. The agent uses the same execution worker and sandbox images as manual batch jobs. An MCP server also exposes those execution capabilities to compatible clients.

## What changed

| Area | Before the AI integration | Current implementation |
| --- | --- | --- |
| Browser | Manual Monaco editor, language and execution mode controls, output and job history | Adds an authenticated AI workspace with a task prompt, model selection, custom cases, activity, run history, code revisions, and Monaco diffs |
| API | Authentication, execution, and job lookup | Adds account-scoped agent submission, status, history, cancellation, and document import |
| Execution | Python and JavaScript code with stdout and stderr capture | Adds stdin for individual tests, bounded output buffering, code and stdin transfer without interpolating either into shell syntax, and agent cancellation checks |
| Queues | Redis list and recovery sweep for sandbox jobs | Keeps the execution list and adds a dedicated BullMQ queue for agent orchestration |
| Database | Users and jobs | Adds agent checkpoints, events, document chunks, vectors, and execution request identifiers |
| Model integration | None | Adds Gemini and Ollama adapters, streaming response parsing, Zod-validated decisions, retry/fallback, token accounting, and estimated generation cost |
| External clients | HTTP APIs for the browser | Adds MCP over local stdio and authenticated Streamable HTTP |
| Evaluation | Manual execution | Adds a deterministic 100-problem dataset, independent test oracles, a benchmark runner, and JSON/CSV exports |
| Deployment | API, execution worker, frontend, Redis, PostgreSQL | Adds agent and MCP service processes, pgvector, automatic SQL migrations at API startup, and configurable host ports |

The new implementation lives primarily under [backend/src/agent](backend/src/agent), [Agent.tsx](frontend/src/components/Agent.tsx), and [002_agent.sql](backend/src/db/migrations/002_agent.sql). Integration changes to shared code are in the [API entry point](backend/src/index.ts), [queue consumer](backend/src/queue/consumer.ts), [Docker execution manager](backend/src/execution/container.manager.ts), [job service](backend/src/services/job.service.ts), [WebSocket handler](backend/src/websocket/ws.handler.ts), and [application shell](frontend/src/App.tsx). Build changes include Node 22 for the backend, locked dependency installation there, and Docker build exclusions for local dependencies and environment files.

## System layout

```mermaid
flowchart LR
  Browser --> Nginx
  Nginx -->|API and WebSocket| API
  API -->|manual synchronous run| Pool[Warm container pool]
  Pool --> Docker[Disposable language containers]
  API -->|manual batch submission| RedisList[Redis execution list]
  API -->|AI submission| BullMQ[Agent queue]
  BullMQ --> Agent[LangGraph agent worker]
  Agent -->|streamed JSON| Gemini
  Agent -->|fallback or direct selection| Ollama
  Agent -->|optional metadata| Langfuse
  Agent --> Tools[Shared execution tools]
  Client[MCP client] --> MCP
  MCP --> Tools
  Tools --> RedisList
  RedisList --> Worker[Execution worker]
  Worker --> Docker
  API --> DB[(PostgreSQL and pgvector)]
  Worker --> DB
  Tools --> DB
  Agent --> DB
  Agent --> PubSub[Redis Pub/Sub]
  Worker --> PubSub
  PubSub --> API
```

Nginx serves the built React application and forwards `/api/` and `/ws` to Express. The API handles identity, HTTP requests, WebSocket clients, and synchronous execution. The execution worker retrieves sandbox jobs and owns batch container lifecycles. The AI worker makes model requests and coordinates sandbox jobs. The MCP process translates protocol calls into the same shared tool operations. PostgreSQL holds durable application records. Redis carries queues, temporary coordination keys, and live messages. Docker starts an ephemeral container for each actual program execution.

## Browser and authentication

The frontend uses React, TypeScript, Vite, Axios, Monaco, and CSS. `main.tsx` mounts the application. `App.tsx` owns manual-mode state and switches between the two workspaces. `AuthContext.tsx` manages the signed-in user and stores the JWT under `codesphere_token` in local storage. `api/client.ts` attaches the token to Axios requests. Registration hashes passwords with bcrypt before inserting a user. Login compares the supplied password with the stored hash, then signs a JWT containing the user identity. Protected routes derive ownership from the verified token. Job lookups use both the job ID and the owner's ID.

In manual mode, the language selector chooses Python or JavaScript. Monaco edits the source, the output panel renders program results, and the history panel reads existing job rows. Synchronous results arrive in the HTTP response. For a batch job, the frontend subscribes to updates for its job ID. In AI mode, the user chooses a language and one of the models configured by the server, writes a natural-language task, and may supply up to five input/expected-output cases. The interface sends a UUID with the submission and can select or cancel a run. Recent runs are loaded from the account's history.

The AI workspace displays source in read-only Monaco. Selecting a revision shows that revision's code and tests. The diff compares it with the immediately preceding revision. Test entries show stdin, expected stdout, actual stdout, stderr, and execution duration. The summary shows elapsed run time, correction count, estimated complexity and cost, reported tokens, and test counts. The complexity estimates come from the model. Test results come from the execution service.

## HTTP routes

Paths below are relative to the Express server. The browser uses the same paths through Nginx for `/api/`.

| Route | Responsibility |
| --- | --- |
| `POST /api/auth/register` | Validate registration data and create an account |
| `POST /api/auth/login` | Check credentials and return a JWT and basic user information |
| `GET /api/auth/me` | Return the authenticated user's profile |
| `POST /api/execute` | Accept language, code, and `repl` or `batch` mode |
| `GET /api/jobs` | Return paginated execution records scoped to the caller |
| `GET /api/jobs/:id` | Return one owned execution record |
| `GET /api/agent` | Return configured model names and up to 50 recent runs |
| `POST /api/agent` | Validate a task and queue an agent run |
| `GET /api/agent/:id` | Return an owned run's status, state, and ordered events |
| `DELETE /api/agent/:id` | Request cancellation for an owned queued or running job |
| `POST /api/agent/documents` | Import a named text document under the caller's account |
| `GET /health` | Check PostgreSQL connectivity and report warm pool sizes |

The agent submission contains `task`, `language`, `model`, `requestId`, and optional `custom`. `model` is a zero-based index into the configured model list. Keep API and worker model order consistent, including while jobs are queued. Reusing the same request UUID under the same account returns the same run record. Generate a fresh UUID for a new task. The current run submission path does not compare a repeated UUID's payload with the original task.

## Manual execution and the Docker sandbox

### Synchronous mode

The API validates the input and creates a running job. The warm pool either hands out an idle container for the chosen runtime or starts one on demand. It replenishes the pool after handing out a warm container. The source runs with an interactive timeout capped at ten seconds. The API persists the result, returns it to the browser, and schedules the used container for destruction. Each warm container serves one execution.

### Batch mode

The API creates a queued job and pushes a JSON payload to the Redis execution list. It returns HTTP 202 with the job ID. The worker uses a dedicated blocking connection to atomically move an item to the processing list. It records a visibility lock, marks the job running, starts a fresh container, persists the result, and publishes a completion event. The recovery sweep checks for processing items whose locks expired and returns them to the execution queue. Completed-job checks reduce duplicate processing. Delivery is at least once, so a crash or lock expiry can repeat physical execution.

Batch is also the execution path for agent tests, MCP calls, and benchmark grading. The current worker consumes one job at a time per consumer process. `AGENT_CONCURRENCY` controls the number of workflows that can be active within an agent worker, independently of sandbox throughput.

### Sandbox implementation

The language registry maps Python to the Python 3.11 sandbox image and `python3`, and JavaScript to the Node.js 20 sandbox image and `node`. Backend processes run on a separate Node 22 image. Adding a runtime also requires updating the validation schemas and frontend language choices in addition to adding an image and registry entry.

The execution manager writes source and stdin to `/tmp/code` inside the container. Base64 chunks carry the source through positional arguments to a fixed command. The runner redirects stdin from the staged file. Docker's multiplexed stream is split into stdout and stderr, with up to 50,000 bytes captured per stream. The manager checks exit status, handles timeout and available out-of-memory information, and returns the elapsed execution duration. A timeout triggers a container kill. Batch containers also have a finite lifetime as a cleanup backstop.

Containers use a non-root sandbox account, no network, a read-only root filesystem, a writable size-limited tmpfs, dropped capabilities, and no-new-privileges. The default memory limit is 128 MiB, the CPU allowance is half a core, and the PID cap is 50. The sandbox containers have no Docker socket or host bind mounts. The trusted API and execution worker have the Docker socket so they can manage containers. The agent and MCP processes use Redis and PostgreSQL to request work. Docker provides process isolation on a shared kernel.

## The AI run from submission to verdict

```mermaid
flowchart TD
  Submit --> Analyse --> Plan
  Plan -->|Documentation query| Retrieve --> Generate
  Plan -->|Self-contained task| Generate
  Generate --> Tests --> Execute --> Evaluate
  Evaluate -->|Failed with budget remaining| Debug --> Execute
  Evaluate -->|Passed or stop condition| Finalize
```

1. **Submit.** The API validates an authenticated request and writes the initial state to `agent_runs`. A unique constraint covers the owner and request UUID. BullMQ uses the run ID as the queue job ID. The job contains the ID used to load the state, while PostgreSQL holds the task and execution history.
2. **Analyse.** The model returns a structured requirements summary and edge cases. The next stage receives those fields.
3. **Plan.** The model proposes the implementation approach and may provide a documentation query. A nonempty query can route the workflow through retrieval before generation.
4. **Retrieve.** The server searches documents belonging to the current account. It saves returned excerpts and reports source names and chunk references.
5. **Generate.** The model returns runnable code, time and space complexity estimates, and a short change summary. The server hashes trimmed source, appends a revision, and saves the draft.
6. **Generate tests.** The model proposes one to five stdin/stdout pairs. The agent combines these with user cases and removes duplicate input/expected pairs. A later correction uses the same suite.
7. **Execute.** The execution tools submit one batch job per case. Each case runs in its own container. The tool waits for persisted results. To pass, the program must exit successfully and match expected stdout after trailing whitespace is trimmed.
8. **Evaluate.** The server categorizes failures as timeouts, syntax errors, runtime errors, or output mismatches. Execution infrastructure failures have a separate error path. The graph chooses either correction or finalization.
9. **Debug.** The model receives the current draft, prior outputs, error messages, and expected values. It can use a literal replacement tool on the draft and must submit a full corrected program. The server rejects a source hash it has already seen.
10. **Finalize.** The server picks the revision with the most passed tests. Ties retain the earlier best revision and a tested revision outranks an untested one. The browser shows the selected revision and the stop reason.

The graph can stop on passing the suite, reaching a configured budget, repeated source, three matching failure signatures, cancellation, or a provider error. A pass applies to the run's cases. Generated expected outputs can be wrong or incomplete, which is why independent evaluation matters.

### State, retries, and cancellation

PostgreSQL checkpoints the graph state and next node at stage boundaries and after intermediate model-tool exchanges. Checkpoint fields include task, plan, draft, tests, revisions, test outcomes, retrieval snippets, token totals, estimated cost, call and execution counts, and iteration count. BullMQ resumes from the saved node after an interruption. A model request interrupted before a checkpoint can repeat.

Infrastructure retries use up to three BullMQ attempts with exponential backoff. A correction iteration changes the program after a real test failure. These are separate counters. The tool layer constructs stable execution keys from the run, graph stage, revision, action and arguments. PostgreSQL stores the key and an stdin digest. A short Redis dispatch key reduces duplicate submissions. Existing completed jobs can be reused on resumption. The database insert and Redis dispatch are separate operations, and this is best-effort idempotency.

Cancellation updates the durable run status and writes a temporary Redis signal. The agent checks run status before stages and actions and aborts active model requests on its periodic check. The batch worker checks the cancellation signal before execution and during an active agent job. Cancellation is cooperative across processes. Completed results and already persisted revisions remain available in run history.

### Limits

| Setting | Default | Scope |
| --- | --- | --- |
| `AGENT_CONCURRENCY` | 2 | Active runs per AI worker |
| `AGENT_FIXES` | 3 | Corrections after the initial implementation |
| `AGENT_CALLS` | 32 | Model decisions and server-dispatched actions counted in the run |
| `AGENT_EXECUTIONS` | 40 | Sandbox executions charged to the run |
| `AGENT_TOKENS` | 50,000 | Budget checked against reported tokens with a conservative prompt allowance |
| `AGENT_MS` | 600,000 ms | Agent wall-time budget from the start of processing |
| `LLM_TIMEOUT_MS` | 90,000 ms | Model request timeout per attempt |

The task is capped at 8,000 characters, generated source at 24,000 characters, and tool-supplied source by the execution schema at 100,000 characters. Each case allows up to 8,192 characters in each of stdin and expected output. Suites accept up to ten cases.

## Model interface and tools

`model.ts` defines provider adapters that accept a model name, prompt, output budget, and abort signal. Gemini streams server-sent events and uses a JSON response MIME type. Ollama streams newline-delimited JSON and uses its JSON format option. CodeSphere assembles fragments, parses the JSON envelope, checks the decision and action arguments with Zod, and dispatches a permitted action. The graph uses the same interface for both providers. The code does not require provider-native function calling.

Gemini is listed first when configured. If the Gemini request cannot complete, the provider adapter can try Ollama when it is configured. Selecting Ollama directly starts with that provider. Retryable failures allow a second attempt on the same provider before fallback. Permanent HTTP errors can advance to the next provider immediately. The frontend receives progress events and validated, persisted results. Raw token deltas and private reasoning are excluded from its event stream.

```json
{"name":"finish","args":{"requirements":"Read two integers and print their sum.","edgeCases":"Zero and negative operands."}}
```

Here `finish` completes requirements analysis. Its required fields change by stage. A malformed decision cannot invoke an action. Prompt context can include the task, current stage, plan, retrieved excerpts, current source, recent test output, and a bounded previous tool response. CodeSphere adds provider-reported input/output usage across completed responses. Estimated generation cost uses configured dollars per million tokens. This estimate excludes embeddings, unfinished requests without usage, and local compute.

| Action | Behavior | Exposed over MCP |
| --- | --- | --- |
| `execute_code` | Queue a sandbox program with optional stdin and return its job ID | Yes |
| `run_test_suite` | Run sequential, isolated cases and return their comparisons | Yes |
| `get_execution_result` | Retrieve a job's status and result within the caller's scope | Yes |
| `get_supported_languages` | Report the current sandbox runtime names and versions | Yes |
| `search_documentation` | Retrieve ranked chunks from the run owner's imports | No |
| `list_workspace_files` | Report whether the generated source exists | No |
| `read_workspace_file` | Read the draft under its runtime-specific filename | No |
| `apply_code_patch` | Replace a uniquely occurring literal in the draft during correction | No |
| `finish` | Submit the current stage's structured output | No |

The agent workspace stores one logical source file, `main.py` or `main.js`. These tools have no host filesystem paths. MCP job access is account-scoped. In an agent run, job lookup additionally checks the run's execution key.

## PostgreSQL and Redis responsibilities

| Record or channel | What it stores or carries |
| --- | --- |
| `users` | Account UUID, email, hashed password, creation time |
| `jobs` | User, language, source, execution mode, status, output, exit code, timestamps, and execution duration. Tool jobs also use an optional request key and stdin digest |
| `agent_runs` | Owner, request UUID, status, timestamps, and JSONB checkpoint |
| `agent_events` | Ordered activity records linked to runs |
| `documents` | Owner, source filename, chunk number, text, digest, and optional 1,536-dimensional vector |
| Redis execution and processing lists | Manual batch, agent sandbox, benchmark and MCP job payloads |
| BullMQ agent queue | Run IDs, scheduling, backoff, worker locks, and agent delivery state |
| Redis temporary keys | Job visibility, execution dispatch coordination, cancellation signals, and MCP call counts |
| Redis Pub/Sub | Live job completion and agent progress notifications |

SQL migrations run in filename order. The original migration creates the users and jobs tables. The AI migration enables the vector extension, augments the jobs table, and creates the three agent-related tables. PostgreSQL's data lives on the `pgdata` Docker volume. Compose currently starts Redis without a named data volume. A Redis recreation can lose queued work and live coordination state even when PostgreSQL records survive.

## WebSocket activity and trace data

The browser connects to `/ws` with its JWT. The server verifies the session and only sends job or agent events to the corresponding account. Manual batch events are routed to clients subscribed to the specific job. The AI worker writes action events under the run ID and publishes notifications through Redis. Streaming progress notifications are transient. The AI browser listens for changes, reloads the persisted run, polls every three seconds while active, and reconnects after a disconnect. Polling and the run endpoint recover saved events that the browser missed.

Langfuse is optional. When enabled, the run UUID ties together model generation records and spans for stages, tools, and validation. They carry operational data such as model, stage, timing, usage, estimated cost, result categories, and retrieval hit counts. The trace adapter omits raw prompts, code, and model outputs. PostgreSQL separately retains task content, revisions, outputs and excerpts for the authenticated product views.

## Document retrieval

Imports are explicit and belong to an account. The upload endpoint accepts a filename and text, with a 60,000-character content limit and an extension allowlist. It screens filenames and text for common credential patterns. There is no automatic repository crawl. The text is split into chunks of up to 1,500 characters on a stride of 1,350. Duplicate text within an import is removed, SHA-256 digests identify chunks, and an unchanged import can skip rewriting. A changed source replaces that account's prior version in a database transaction.

Keyword search uses PostgreSQL full-text ranking. With a configured `EMBEDDING_MODEL`, Gemini can embed imported chunks and queries and PostgreSQL can score their vector similarity. Hybrid search combines the keyword score and vector score. Search can filter by filename and returns up to four positive-scoring chunks with references. The model is instructed to treat excerpts as untrusted data. Choosing Ollama for generation still allows cloud embedding if the embedding setting is enabled. Import filters catch common patterns, so review files before sending them to either service.

## MCP access

MCP exposes four shared execution tools using the official SDK. In stdio mode, a trusted local client starts the server process with `--stdio` and `MCP_USER_ID`, which must be an existing account UUID. Application logs are disabled for stdio to keep stdout available for the protocol. The HTTP service supports stateless Streamable HTTP requests at `POST /mcp` and uses the same bearer JWT as the API. Browser-origin requests are checked against `MCP_ORIGIN`. Both transports use Redis to enforce a fixed-window rate limit of 20 calls per account per minute. Each successful tool response includes structured data and text content for clients.

## Deployment and the localhost fix

| Compose service | Role | Current local endpoint or mapping |
| --- | --- | --- |
| `frontend` | Nginx and compiled React app | `localhost:3000` to container port 80 |
| `backend` | Express API, WebSocket, migrations, warm pool | `localhost:3001` to container port 3001 |
| `worker` | Sandbox execution and Redis list recovery | Internal |
| `agent` | BullMQ consumer and LangGraph orchestration | Internal |
| `mcp` | Authenticated Streamable HTTP server | `localhost:33002/mcp` to container port 3002 |
| `postgres` | PostgreSQL 15 with pgvector | `localhost:55432` to container port 5432 |
| `redis` | Queues, coordination and live events | `localhost:6379` to container port 6379 |

When the UI initially failed to open, local Windows PostgreSQL already held port 5432. Another Compose project held port 3002. The CodeSphere PostgreSQL container had not started and the frontend was still in the Created state. The project-local `.env` now sets `PG_PORT=55432` and `MCP_PORT=33002`. These values change host mappings. Service-to-service connections still use Compose names and internal ports, such as `postgres:5432`. The existing volume was preserved. After startup, the UI returned HTTP 200, the authenticated API proxy route returned the expected HTTP 401 without a token, and the health route reported PostgreSQL up with two idle containers per language.

For host-side scripts, use a PostgreSQL connection string that points to `127.0.0.1:55432` and a Redis connection string that points to `127.0.0.1:6379`. Compose supplies internal service URLs to its containers. Keep API keys and JWT settings in the ignored `.env`. The tracked template contains configuration names and safe sample settings. [README.md](README.md) contains the build, startup, and client configuration commands.

## Test and benchmark evidence

The unit suite checks the benchmark dataset, document import filters, Gemini streaming parser, malformed Ollama output, and retry-to-fallback behavior. A disposable Docker integration run used a scripted Ollama-style model that intentionally generated the wrong answer, then corrected it after receiving real Docker output. That run also checked manual REPL and batch execution, MCP discovery on both transports, HTTP MCP execution, WebSocket activity, cancellation, account isolation, and absence of file carryover between test containers. The live Gemini 3.5 Flash Lite addition run passed six executions across five distinct inputs. Deduplication of identical case pairs was added afterward and verified with the integration fixture.

The benchmark dataset combines ten list transformations with ten tasks such as sorting, frequency counting, inversions, longest increasing subsequence, maximum subarray, next greater value, and CRC32. Each problem has five cases with expected results computed by deterministic functions in the evaluator. The model sees the problem statement. Independent cases are supplied to the execution tools after the agent is finished. The runner compares single generation, iterative feedback, and a retrieval-enabled arm for the CRC32 tasks. It grades first and selected revisions and exports observations and group metrics such as correctness, successful corrections, iterations, failure types, latency, tokens, and estimated cost. The full benchmark has not been run. The live addition run is a smoke test.

Local Ollama was offline during verification, so its fallback path was exercised with simulated responses. Langfuse export and live vector embedding were not verified. The agent currently targets single-file programs using the standard library available in the runtime images. It has no package-installation or multi-file project workflow.

## Where to read the implementation

| Question | Source |
| --- | --- |
| How does a manual run reach Docker? | [Execution service](backend/src/services/execution.service.ts), [worker consumer](backend/src/queue/consumer.ts), [container manager](backend/src/execution/container.manager.ts) |
| Where are model decisions made and validated? | [Workflow](backend/src/agent/workflow.ts), [model adapter](backend/src/agent/model.ts) |
| Which calls share test and execution logic? | [Execution tools](backend/src/agent/tools.ts), [MCP server](backend/src/agent/mcp.ts) |
| How does the agent recover or cancel? | [Queue](backend/src/agent/queue.ts), [worker](backend/src/agent/worker.ts), [agent routes](backend/src/agent/routes.ts) |
| How are documents and events stored? | [Agent migration](backend/src/db/migrations/002_agent.sql), [retrieval](backend/src/agent/rag.ts), [WebSocket handler](backend/src/websocket/ws.handler.ts) |
| Where does the browser render the workspace? | [Application shell](frontend/src/App.tsx), [agent workspace](frontend/src/components/Agent.tsx) |
| What verifies the integration? | [Unit suite](backend/test/agent.test.ts), [integration harness](backend/test/integration.cjs), [benchmark dataset](backend/src/agent/dataset.ts), [benchmark runner](backend/src/agent/benchmark.ts) |
