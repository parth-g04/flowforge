# FlowForge — durable workflows for HR & finance approvals

A finance team can track an expense claim across manager approval, reimbursement and rollback.

[Local verification](VERIFICATION-LOCAL.md) · [Architecture](docs/ARCHITECTURE.md)

> A multi-tenant engine that runs long business processes (leave approval, employee onboarding,
> expense reimbursement) defined as JSON. It handles human approvals with SLA escalation, parallel
> branches, saga rollbacks and AI receipt extraction, and **every workflow resumes exactly where it
> stopped, even when workers are `kill -9`'d mid-step**. Built on plain PostgreSQL, with a
> drag-and-drop designer.

**Stack:** Node 22 · TypeScript (strict) · Fastify 5 · Zod · PostgreSQL 16 (queue, timers, RLS) · React 18 + React Flow + TanStack Query + Tailwind · Vitest · Playwright · Prometheus/Grafana · OpenTelemetry

| Proof | Result (see [docs/RESULTS.md](docs/RESULTS.md)) |
|---|---|
| Crash test: 1,000 instances × 6 steps, workers `kill -9`'d every 2–5 s | **16 kills, 1,000/1,000 COMPLETED, 4,000/4,000 side effects exactly once**, 27 idempotent replays absorbed, 0 orphan tasks |
| Negative control: same test against an API that ignores idempotency keys | **28 duplicated side effects** → the test fails, as it must |
| Throughput (I/O-bound steps, 100 ms external latency, 2 vCPU laptop-class VM) | 1 → 2 → 4 workers: **20.7 → 35.5 → 49.6 instances/s** (124 → 298 steps/s), plateau when the 2 vCPUs saturate |
| Tenant isolation | RLS on every tenant table; crafted-id / forged-token / no-context attacks return nothing (tests) |
| Test suite | **187 unit + integration tests** against real PostgreSQL 16, plus a Playwright E2E |

<p align="center">
  <img src="docs/screenshots/instance-timeline-compensation.png" width="860" alt="Instance timeline: onboarding failed at payroll; laptop order, IT account and employee record compensated in reverse order"/>
</p>

<details>
<summary>More screenshots (inbox, designer, audit log)</summary>

![Manager inbox with SLA countdown](docs/screenshots/inbox.png)
![Designer with live validation and schema-generated side panel](docs/screenshots/designer.png)
![Append-only audit log](docs/screenshots/admin-audit.png)

The screenshots were captured from a local build (see “How this repo was verified”); the designer
canvas in that build used a React Flow stand-in, so edge routing looks simpler than the real app.
</details>

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    W[React app<br/>designer · inbox · instances · admin]
  end
  subgraph API[api — Fastify]
    A1[JWT auth → tenant ctx → RBAC] --> A2[Zod-validated handlers]
    A2 --> A3["withTenantTx<br/>(BEGIN; SET LOCAL app.tenant_id)"]
  end
  subgraph Workers[worker × N]
    K1["claim: FOR UPDATE SKIP LOCKED<br/>+ 60 s lease"] --> K2[handler<br/>http · email · set_vars · condition · ai_extract]
    K2 --> K3["commit in ONE tx:<br/>verify lease · history · next tasks · instance (optimistic version)"]
    S[scheduler leader<br/>pg_try_advisory_lock:<br/>timers · SLA · reaper]
  end
  PG[(PostgreSQL 16<br/>definitions · instances · tasks · timers<br/>human_tasks · step_executions · audit_log<br/>RLS on every table)]
  HR[fake-hrms<br/>idempotency-key aware<br/>effect ledger]
  AI[OpenAI-compatible LLM<br/>or recorded fixtures]
  W -- REST + SSE --> API
  A3 --> PG
  K1 --> PG
  K3 --> PG
  S --> PG
  K2 -- Idempotency-Key --> HR
  K2 --> AI
  K2 --> MP[Mailpit]
  API & Workers -. metrics .-> PR[Prometheus → Grafana]
  API & Workers -. OTLP .-> J[Jaeger]
```

### Task lifecycle (the heart of the crash-safety story)

```mermaid
stateDiagram-v2
  [*] --> READY: step entered (same tx as previous step's commit)
  READY --> RUNNING: claim — SELECT … FOR UPDATE SKIP LOCKED, locked_until = now + lease
  RUNNING --> RUNNING: heartbeat extends lease every 20 s
  RUNNING --> DONE: commit — lease still mine → history + next tasks + instance update
  RUNNING --> READY: retryable error → attempt+1, run_after = backoff + jitter
  RUNNING --> READY: worker died → reaper (lease expired) — SAME attempt & idempotency key
  RUNNING --> FAILED: permanent error / attempts exhausted → saga compensation
  DONE --> [*]
  FAILED --> [*]
```

### Instance lifecycle

```mermaid
stateDiagram-v2
  [*] --> RUNNING
  RUNNING --> WAITING: only human tasks / timers outstanding
  WAITING --> RUNNING: decision or timer fired
  RUNNING --> COMPLETED: end step
  RUNNING --> COMPENSATING: step failed / cancel
  WAITING --> COMPENSATING: cancel
  COMPENSATING --> FAILED: all compensations done (after failure)
  COMPENSATING --> CANCELLED: all compensations done (after cancel)
  RUNNING --> FAILED: failure with nothing to compensate
```

## Guarantees — exactly-once effects via idempotency

A distributed system cannot make "call the HR system" and "commit to Postgres" atomic. FlowForge
gets **exactly-once *effects*** from three pieces that each do one simple thing:

1. **At-least-once execution.** A task is only `DONE` once its result is committed. If a worker dies
   anywhere before that, its lease expires and the reaper hands the task to another worker.
2. **A stable idempotency key.** `sha256(instance_id : step_id : kind [: visit])` — independent of
   the attempt and the worker — is sent as `Idempotency-Key` on every external call. The external
   system stores the key with its result and *replays* the stored result on a repeat
   ([fake-hrms](apps/fake-hrms/src/app.ts) behaves like Stripe/Adyen-style APIs).
3. **One transaction per state transition.** The commit verifies the lease is still ours
   (`locked_by = me AND status = 'RUNNING' FOR UPDATE`), inserts the history row, applies outputs,
   inserts the next tasks/timers/human tasks and bumps the instance version — all or nothing. A
   unique index makes a second successful commit of the same task impossible.

Consequences and limits (stated honestly): effects are exactly-once **only where the downstream
honours the key** (email through providers that de-duplicate; the Mailpit sink does not, so a crash
between "sent" and "committed" can duplicate a dev email). Pure steps (`set_vars`, `condition`) have
no external effect and are simply re-run.

## Quick start

Prerequisites: Node 22+, pnpm 9, Docker.

```bash
pnpm install
cp .env.example .env
pnpm run up            # postgres, mailpit, jaeger, prometheus, grafana  (note: `pnpm up` is pnpm's update command)
pnpm migrate           # schema + RLS + least-privilege login roles ff_app / ff_worker
pnpm seed              # tenants acme + globex, users, 3 example workflows
pnpm dev               # api :3000 · worker (metrics :9464) · fake-hrms :4000 · web :5173
```

Open http://localhost:5173 and sign in (tenant `acme`, password `flowforge123`):

| user | roles | use it to |
|---|---|---|
| `employee@acme.test` | employee | start leave / expense requests |
| `manager@acme.test` | approver (manager of employee) | approve from the inbox |
| `ceo@acme.test` | approver (skip-level) | receives SLA escalations |
| `hr@acme.test`, `finance@acme.test` | approver + hr / finance | long-leave and > 5,000 approvals |
| `designer@acme.test` | designer | build and publish workflows |
| `admin@acme.test` | admin | users, audit log, fast-forward clock |

Other UIs: API docs http://localhost:3000/docs · Mailpit http://localhost:8025 · Grafana http://localhost:3001 (dashboard *FlowForge — engine*) · Jaeger http://localhost:16686

### Two-minute demo

1. **Designer** → *Load template: Leave Request* → click a node, edit it in the schema-generated side
   panel (validation errors show live on the node) → *Publish*.
2. **employee** → *Start workflow* → Leave Request, 2 days.
3. **manager** → *Inbox* shows the card with its 48 h SLA countdown. Instead of approving, fast-forward
   time: `pnpm clock advance PT49H` (or `POST /dev/clock/advance` as admin).
4. **ceo** → the task was escalated to the skip-level (audit log: `human_task.escalated`). Approve.
5. The instance timeline (live over SSE) shows balance deducted, the parallel email + payroll
   branches, the join and `COMPLETED`; the email is in Mailpit.
6. `pnpm chaos` — 1,000 instances while workers are killed every 2–5 s; prints the verification.

## Commands

| command | what it does |
|---|---|
| `pnpm test` | Vitest: DSL unit tests + integration tests on real PostgreSQL (uses `DATABASE_URL`, otherwise starts a Testcontainer) |
| `pnpm test:e2e` | Playwright: design + publish → submit → approve → COMPLETED (starts the stack via `webServer`) |
| `pnpm chaos` | crash test (env: `INSTANCES`, `WORKERS`, `KILL_MIN_MS`, `KILL_MAX_MS`, `FAIL_RATE`, `HRMS_DEDUPE=0` for the negative control) |
| `pnpm bench` | throughput with 1/2/4/8 worker processes (env: `INSTANCES`, `HRMS_LATENCY_MS`) |
| `pnpm clock advance PT49H` | fast-forward the shared dev clock (requires `FF_DEV_CLOCK=true`) |
| `pnpm lint` / `pnpm typecheck` | ESLint (`no-explicit-any`, no eval/vm) + Prettier / `tsc --strict` |
| `make setup` / `make run` / `make test` / `make up` / `make down` | the same via Make |

## Workflow DSL reference

A definition is JSON validated by Zod ([packages/dsl/src/schema.ts](packages/dsl/src/schema.ts)).
Values can reference data with paths — `$.input.x`, `$.vars.y`, `$.steps.<id>.output.z` — and strings
can interpolate `${$.input.name}` or allow-listed environment variables `${env.HRMS_URL}`.
Conditions and assignments use **JSONLogic** (`{"var": "input.days"}`); there is no `eval`.

| type | key fields | behaviour |
|---|---|---|
| `human_task` | `assignee` `{user}` \| `{role}` \| `{role: manager_of\|skip_level_of, of}`, `outcomes`, `next{outcome→step}`, `form.fields`, `sla{after, action: escalate\|auto_outcome, to, outcome}`, `save_as` | creates an inbox task; SLA timer escalates (reassign + notify + audit) or auto-decides |
| `condition` | `expr` (JSONLogic), `next{true,false}` | branches on the result |
| `http` | `method`, `url`, `body`, `headers`, `retry{max_attempts, backoff, initial, max}`, `timeout`, `compensate`, `save_as`, `next` | sends `Idempotency-Key`; 5xx/408/409/425/429/network → retry, other 4xx → fail |
| `email` | `to`, `template` or `subject`/`body`, `retry`, `next` | templated email via Mailpit (or log) |
| `set_vars` | `vars{name: JSONLogic \| $.path \| literal}`, `next` | assigns workflow variables |
| `timer` | `wait` (ISO-8601, e.g. `PT1H`) or `until` (JSONLogic → date), `next` | durable wait (a row in `timers`) |
| `parallel` | `branches[]`, `join: all\|any`, `next` | forks; branch tails omit `next`; `any` cancels the losing branches |
| `ai_extract` | `file` (`$.input.receipt_file_id`), `schema: receipt`, `min_confidence`, `fallback` (human_task), `save_as`, `next` | LLM with JSON-schema output → Zod check → low confidence/invalid routes to `fallback`, prefilled |
| `subworkflow` | `definition_key`, `input`, `save_as`, `next` | starts a child instance; parent resumes with its result |
| `end` | `status: COMPLETED\|FAILED`, `result` | finishes the instance |

The static validator reports `path: reason` errors for: unknown step types/fields, missing start,
unknown `next` targets, uncovered or unknown outcomes, unreachable steps, missing `next` outside
branches, branches that reach `end` or jump to the join, steps shared by two branches, invalid
compensation handlers, unknown JSONLogic operators, and **cycles that do not pass through a
`human_task` or `timer`** (which would busy-loop the workers). Examples:
[leave_request](packages/dsl/examples/leave_request.json) ·
[employee_onboarding](packages/dsl/examples/employee_onboarding.json) ·
[expense_reimbursement](packages/dsl/examples/expense_reimbursement.json).

## Repository layout

```
packages/dsl        Zod schemas, validator, JSONLogic, paths, durations, form descriptors (shared FE/BE)
packages/engine     withTenantTx, state machine, worker loop, scheduler, handlers, metrics, migrator
apps/api            Fastify REST + SSE, JWT/refresh rotation, RBAC, audit, OpenAPI (/docs)
apps/worker         worker process: task loop + leader-elected scheduler + /metrics
apps/web            React app: designer (React Flow), inbox, start forms, instances, admin
apps/fake-hrms      idempotency-aware external system with an effect ledger and fault injection
db/migrations       SQL migrations (RLS policies, roles, queue functions)
tests/chaos         kill -9 crash test     tests/bench  throughput     tests/e2e  Playwright
infra/              docker-compose, Prometheus, Grafana dashboard
docs/               ARCHITECTURE, DECISIONS (ADRs), RESULTS, API, openapi.json
```

## How this repo was verified

Everything below was run in the build environment (2 vCPU Linux VM, Node 22, PostgreSQL 16.15) —
see [docs/RESULTS.md](docs/RESULTS.md) for raw outputs:

- **All 187 Vitest tests pass** against a real PostgreSQL 16 (RLS, SKIP LOCKED concurrency with
  4 workers × 200 instances, lease takeover, crash-before-commit, SLA escalation, scheduler failover,
  compensation, join under concurrency ×100, versioning, AI fallback, full HTTP API incl. SSE).
- **The API, worker and fake-hrms ran as real processes** (seed → login → start → inbox → dev-clock
  escalation → decide → COMPLETED), and the **chaos test killed real worker processes with SIGKILL**.
- **The Playwright E2E passed** in real Chromium against that stack with a production React bundle.
- `tsc --strict` is clean for all backend code; Prettier check is clean.

The build environment had **no access to the npm registry**, so a few packages were replaced by
local stand-ins *during verification only* (nothing in this repo depends on them): `fastify` and its
plugins, `pg` (a wire-protocol client with SCRAM auth), `jose`, `argon2` (scrypt-based),
`prom-client`, `pino`, `vitest` (mapped onto `node:test`), `@playwright/test` (mapped onto the real
`playwright` library), `@xyflow/react` and `@tanstack/react-query` (minimal renderers for the E2E).
`zod`, `react`, `react-dom`, `typescript`, `playwright`/Chromium were the real packages. Not run
locally: ESLint, `vite build`, the web app's `tsc` check, Docker/Testcontainers, the OpenTelemetry
exporters. Run `pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm test:e2e` once after
cloning to confirm against the real packages (CI does exactly that).

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — spec + implementation notes and deviations
- [docs/DECISIONS.md](docs/DECISIONS.md) — ADRs (why Postgres as a queue, RLS roles, optimistic versions, …)
- [docs/RESULTS.md](docs/RESULTS.md) — chaos test, negative control, throughput, test inventory
- [docs/API.md](docs/API.md) + [docs/openapi.json](docs/openapi.json) — HTTP API

MIT licensed.
