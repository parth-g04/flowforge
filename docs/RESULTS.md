# Results

All numbers below were measured on **one 2-vCPU Linux VM** (Intel Xeon @ 2.10 GHz, 7 GB RAM,
Node 22.23, PostgreSQL 16.15 with default settings) where PostgreSQL, the fake HRMS, the test runner
and every worker process share the same two cores. Treat absolute throughput as a lower bound;
the *shape* (correctness under crashes, scaling of I/O-bound work) is the point. Raw JSON for every
run is in [docs/results/](results/). Reproduce with `pnpm chaos` and `pnpm bench`.

## 1. Crash test — exactly-once side effects under `kill -9`

Setup (`tests/chaos/run.ts`): a fresh database; 4 worker **processes**; 1,000 instances of a 6-step
workflow (`set_vars → 4 × http → end`, i.e. 4,000 external side effects); fake-hrms injects 5 %
transient 503s and has 150 ms latency, split half before and half *after* recording the effect, so a
worker killed in the second half has caused the effect but never sees the acknowledgement. Every
2–5 s a random worker gets `SIGKILL` and a replacement starts. Lease 5 s, heartbeat 1.5 s, reaper 1 s.

| run | kills | wall time | instances COMPLETED | effects (expected 4,000) | missing / duplicated | idempotent replays absorbed | orphan RUNNING tasks | duplicate step commits | verdict |
|---|---|---|---|---|---|---|---|---|---|
| worker concurrency 10 | 6 | 27.9 s | **1000 / 1000** | **4000** | 0 / 0 | 24 | 0 | 0 | ✅ PASSED |
| worker concurrency 3 (longer run, more kills) | 16 | 65.6 s | **1000 / 1000** | **4000** | 0 / 0 | 27 | 0 | 0 | ✅ PASSED |
| **negative control**: fake-hrms ignores `Idempotency-Key` (`HRMS_DEDUPE=0`) | 17 | 66.4 s | 1000 / 1000 | 4028 | 0 / **28** | 0 | 0 | 0 | ❌ FAILED (as intended) |

What the numbers say:
- **Replays absorbed (24, 27)** are exactly the dangerous cases: the effect happened, the worker died
  before committing, another worker re-ran the step after the lease expired and sent the *same* key,
  and the external system returned the stored result instead of acting twice.
- The **negative control** proves the test is sensitive: the same crash pattern against a naive API
  produces 28 duplicate side effects (duplicate laptop orders, duplicate payroll enrolments, …).
- 218 injected 503s were retried with exponential backoff + jitter; 20 different worker processes
  committed work over the run; no task was left `RUNNING` and no step was committed twice.

## 2. Throughput with 1 / 2 / 4 / 8 workers

Setup (`tests/bench/throughput.ts`): fresh database per row, queue pre-filled with N instances of the
same 6-step workflow, then N worker processes (concurrency 10 each) drain it; no faults, no kills.
"Steps" = committed step executions (6 per instance). Instance latency includes queue wait, because
all instances start at t=0.

**a) External calls with 100 ms latency (I/O-bound, realistic for HR/finance APIs) — 500 instances**

| workers | wall time | instances/s | steps/s | p50 instance | p95 instance |
|---|---|---|---|---|---|
| 1 | 24.1 s | 20.7 | 124.4 | 21.4 s | 23.6 s |
| 2 | 14.1 s | 35.5 | 213.2 | 12.5 s | 13.4 s |
| 4 | 10.1 s | **49.6** | **297.5** | 8.9 s | 9.3 s |
| 8 | 10.2 s | 49.0 | 293.9 | 9.0 s | 9.3 s |

**b) Instant external calls (CPU/commit-bound) — 1,000 instances**

| workers | wall time | instances/s | steps/s |
|---|---|---|---|
| 1 | 14.1 s | 70.8 | 425.1 |
| 2 | 14.2 s | 70.6 | 423.3 |
| 4 | 14.2 s | 70.5 | 423.0 |
| 8 | 17.4 s | 57.4 | 344.4 |

Interpretation: when steps wait on external systems, adding workers adds parallelism (2.4× from 1→4
workers) until the two vCPUs saturate. When steps are instant, a single worker already saturates the
machine — the bottleneck is PostgreSQL commits and CPU shared with the database — and more processes
only add contention. On separate hosts (database on its own machine, workers elsewhere) the I/O-bound
curve continues; the next limits are commit latency and the claim query, addressed by batching
commits, partitioning `tasks`, or moving the hot queue to a broker (ADR-001).

## 3. Test inventory (`pnpm test`) — 187 tests, all passing

| suite | tests | covers |
|---|---|---|
| `packages/dsl` duration / jsonlogic / paths / input / forms | 39 | ISO-8601, JSONLogic semantics + safety (no prototype access, depth limit), path resolution, templating, input schemas, schema-derived forms |
| `packages/dsl` validator + examples | 43 | every validator rule with exact `path: reason` assertions; the 3 example definitions |
| `packages/engine` rls | 10 | roles without BYPASSRLS, RLS on every table, crafted ids, cross-tenant writes, no-context = empty, no pooled leakage, queue-function grants, append-only audit |
| `packages/engine` engine | 8 | linear flow, condition branches, retry with stable key, crash after effect before commit, lease takeover rejected, permanent 4xx, exhausted retries, event stream |
| `packages/engine` concurrency | 1 | 200 instances × 4 concurrent workers: no overlapping executions, one success per step, work distributed |
| `packages/engine` human | 8 | manager_of / skip_level_of / role assignment, authorization, forms, 48 h SLA escalation (reassign + notify + audit), auto-outcome, timer cancel, wait step, scheduler failover, two schedulers never double-fire |
| `packages/engine` saga | 6 | onboarding fails at payroll → reverse-order compensation verified in the HRMS ledger, compensation retries, cancel → CANCELLED, join `any`, **join under concurrency (100 runs)**, version pinning |
| `packages/engine` ai | 7 | high/low confidence, Zod-invalid output, missing recording, >5000 → finance, JSON-schema request, subworkflow |
| `apps/api` auth / rbac / definitions / instances | 61 | login, expiry, forged tokens, refresh rotation + reuse detection, full role × endpoint matrix, tenant isolation through HTTP, draft/validate/publish/versioning + audit, start → inbox → decide → COMPLETED, SSE, cancel, file upload + AI flow, health/metrics/OpenAPI |
| `apps/fake-hrms` | 4 | idempotency replay, key reuse, fault injection before/after the effect |

Plus **Playwright E2E** (`tests/e2e/leave.spec.ts`): designer loads the leave template, edits a step,
sees live validation block an invalid graph, publishes; employee submits; manager approves from the
inbox; employee sees `COMPLETED` and the timeline. Passed in Chromium against the running stack.

## 4. How these were produced

- Tests: Vitest-compatible suites executed with Node's test runner against PostgreSQL 16 (the build
  environment had no npm registry access; see the README section "How this repo was verified").
- Chaos/bench: `DATABASE_URL=postgres://… pnpm chaos` / `pnpm bench`, with
  `INSTANCES=1000 WORKER_CONCURRENCY=3`, `HRMS_DEDUPE=0` for the control, and
  `INSTANCES=500 HRMS_LATENCY_MS=100` for table 2a.
