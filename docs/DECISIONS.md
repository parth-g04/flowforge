# Architecture Decision Records

## ADR-001: PostgreSQL is the queue (SELECT … FOR UPDATE SKIP LOCKED)
Context: Workflow state, history and the next tasks must change atomically.
Decision: Tasks are rows. Workers claim with `FOR UPDATE SKIP LOCKED LIMIT n`, set a lease
(`locked_until`) and commit results in the same database as the state.
Alternatives considered: Redis/RabbitMQ/Kafka + outbox. A broker gives higher throughput but forces a
two-system commit (state in Postgres, message in the broker) that needs an outbox and de-duplication.
Consequences: One system to operate and reason about; exactly the property the crash test checks.
Throughput is bounded by Postgres commit rate (see RESULTS.md); scaling path = partitioned task
tables, per-priority queues, or moving the hot queue to a broker with an outbox.

## ADR-002: Tenant isolation with RLS, least-privilege roles and SECURITY DEFINER queue functions
Context: The worker must find READY tasks of every tenant, which RLS correctly forbids.
Decision: Every tenant table has `tenant_id` and an RLS policy `tenant_id = ff_current_tenant()`
where `ff_current_tenant()` reads `current_setting('app.tenant_id', true)`. All tenant access goes
through `withTenantTx`, which runs `set_config('app.tenant_id', $1, true)` — the parameterisable form
of `SET LOCAL`, so the context dies with the transaction and cannot leak through the pool. Services
log in as `ff_app` (member of `app_user`) and `ff_worker` (`app_user` + `queue_role`); none has
BYPASSRLS or owns tables. The only cross-tenant operations (claim, reap, due timers, gauges, tenant by
slug for login) are narrow `SECURITY DEFINER` functions executable by `queue_role` / `app_user`.
Alternatives: a BYPASSRLS worker role (one bug leaks everything); schema-per-tenant (migrations × N).
Consequences: A query that forgets the tenant filter returns nothing instead of another tenant's data.
Unset context = empty tables (tested). Migrations must run as the owner, never as a service role.

## ADR-003: Optimistic instance versions, plus FOR UPDATE for joins
Context: Parallel branches commit concurrently on the same instance.
Decision: Every commit reads the instance, computes the transition, and writes it back with
`WHERE version = $expected`; a lost race throws `VersionConflictError` and the whole transaction is
retried from fresh state (`withInstanceTx`). JOIN tasks load the instance `FOR UPDATE` so branch
arrivals are counted strictly one at a time.
Alternatives: always `FOR UPDATE` (simpler, serializes every step of an instance); SERIALIZABLE.
Consequences: Branches run in parallel; conflicts are cheap retries (`ff_commit_conflicts_total`).
Side effects inside a retried transaction (metrics) are deferred with `tx.afterCommit`.

## ADR-004: Plain `pg` + SQL instead of Kysely; an in-house migrator in node-pg-migrate's format
Context: the initial design listed Kysely and node-pg-migrate.
Decision: The engine's SQL (SKIP LOCKED CTEs, SECURITY DEFINER calls, optimistic updates) is written
as parameterised SQL through a tiny `Tx` wrapper; migrations are `.sql` files with
`-- Up Migration` / `-- Down Migration` markers applied by `packages/engine/src/migrate.ts` into the
same `pgmigrations` table node-pg-migrate uses (so `node-pg-migrate up` also works).
Alternatives: Kysely for typed queries; node-pg-migrate CLI.
Consequences: The interesting SQL reads exactly like the architecture doc; fewer dependencies; row
types are declared by hand (`types.ts`). Kysely could be added for the CRUD-style API queries later.

## ADR-005: An allow-listed JSONLogic evaluator instead of json-logic-js
Context: Expressions must never execute code.
Decision: `packages/dsl/src/jsonlogic.ts` implements JSONLogic semantics for an explicit operator
allow-list, reads only own properties (no `__proto__`/`constructor` walks), bounds nesting depth, and
exposes `lintLogic` so the validator rejects unknown operators at design time.
Alternatives: json-logic-js (mutable global operator table via `add_operation`, prototype access).
Consequences: Same rule format as jsonlogic.com; ~250 lines that are fully unit-tested.

## ADR-006: Idempotency key = sha256(instance_id : step_id : kind [: visit])
Context: Retries after crashes must send the same key; legitimate loops must not.
Decision: The key is attempt- and worker-independent. A per-step `visit` counter (stored in the
instance context) is appended from the second visit on, so a "request changes" loop that re-enters a
step produces a new effect. Compensations use `<compensate step><-<original step>` + sequence.
Consequences: `tasks.idempotency_key` is UNIQUE, so even enqueueing is idempotent.

## ADR-007: Pure steps (condition, set_vars) run as worker tasks
Context: They could be evaluated inline while committing the previous step.
Decision: They run through the same claim/commit path as http/email.
Consequences: One uniform history and retry model (and visible in the timeline) at the cost of an
extra round trip per pure step. `end`, `parallel` (fork), `human_task`, `timer` and `subworkflow` are
handled inline because they only create rows.

## ADR-008: Durable timers as rows; one scheduler leader via a session advisory lock
Decision: `timers(fire_at, fired, cancelled)`. Every worker process runs a scheduler candidate that
calls `pg_try_advisory_lock` on a dedicated connection; the holder fires due timers (each inside its
tenant transaction, `FOR UPDATE SKIP LOCKED` + `fired` flag so even two leaders cannot double-fire),
runs the lease reaper and refreshes gauges. If the leader dies, Postgres drops its session and its lock.
Consequences: Timers survive restarts by construction; failover takes at most one tick (tested).

## ADR-009: Saga compensation runs sequentially in reverse completion order
Decision: On failure (or cancel) the engine cancels outstanding work, reads `step_executions` of
successful EXECUTE steps in descending id order (= completion order) and enqueues one COMPENSATE task
at a time, each with its own retries (min 5 attempts). A compensation that still fails ends the
instance FAILED with an explicit error for an operator.
Alternatives: parallel compensation (faster, but undo order matters for dependent effects).

## ADR-010: SSE by polling an `instance_events` table
Decision: Every transition appends to `instance_events` in the same transaction; the SSE route polls
`id > last_event_id` every 500 ms and supports `Last-Event-ID` resume.
Alternatives: LISTEN/NOTIFY (needs a dedicated connection per API process and loses events while
disconnected). Consequences: Simple, resumable, RLS-protected; ~2 cheap indexed queries/s per viewer.

## ADR-011: A shared dev clock offset for SLA demos
Decision: Engine code uses an injected `Clock` (rule 6). Tests use `ManualClock`. In dev,
`FF_DEV_CLOCK=true` makes api and worker add `ff_dev_clock.offset_ms` to wall time;
`pnpm clock advance PT49H` / `POST /dev/clock/advance` move it. Auth token expiry uses real time.

## ADR-012: Zod validates; route JSON schemas are documentation only
Decision: Handlers parse `unknown` input with Zod (rule 7). Fastify's validator/serializer compilers
are replaced with pass-throughs, and route `schema` blocks are generated from the same Zod schemas
(`apps/api/src/openapi.ts`) for @fastify/swagger. Consequences: one source of truth, no AJV/Zod drift.

## ADR-013: Refresh tokens: opaque, hashed, rotated, family revocation on reuse
Decision: Access JWT (HS256, 15 min). Refresh token = `<tenant_id>.<32 random bytes>`; only its SHA-256
is stored. Each refresh revokes the presented token and issues a new one in the same family; presenting
a revoked token revokes the whole family (theft signal) and is audited. The tenant prefix lets the
refresh endpoint open the right tenant transaction without a cross-tenant lookup.

## ADR-014: Interpretations of ambiguous spec points
- **Branch ends.** A parallel branch is everything reachable from its first step; the branch tail has
  no `next`. When it completes the engine enqueues a JOIN task. Branches may not reach `end` or jump
  to the join target (validator errors).
- **`next` on a parallel step** is the step after the join (as in the spec example).
- **Roles.** RBAC uses the four core roles; additional role names (`hr`, `finance`) are free-form and
  used only for human-task assignment.
- **"See own instances".** Employees see instances they started or have (had) a human task on.
- **Unresolvable assignees** (no manager) fall back to role `admin` and record why on the timeline.
- **`POST /users`, `POST /tenants`** are admin-only; creating tenants additionally requires being an
  admin of `PLATFORM_TENANT_SLUG`.
- **Files** are stored on disk (`FILES_DIR/<tenant>/<id>`) with metadata + sha256 in an RLS table.

## ADR-015: AI extraction with recorded fixtures and a human fallback
Decision: The `ai_extract` handler sends the receipt to an OpenAI-compatible `/chat/completions`
endpoint with `response_format: json_schema` (strict). The answer is validated with the shared Zod
`ReceiptSchema`; confidence below `min_confidence`, invalid JSON, schema violations or a missing
recording route to the `fallback` human task with the model's guess prefilled. `AI_MODE=recorded`
replays fixtures keyed by the file's sha256 (deterministic tests); `AI_MODE=record` fills missing
fixtures from the live API. The bundled fixtures were authored by hand in the OpenAI response format.

## ADR-016: Run TypeScript with tsx (no backend build step)
Decision: Backend packages export `src/*.ts`; `tsx` runs them in dev, prod and tests (Vitest handles
TS natively). Code uses only erasable syntax (`erasableSyntaxOnly`), so Node ≥ 22.18 can also run it
directly. Consequences: no dist/ drift between packages; slightly slower cold start.

## ADR-017: The frontend uses a dependency-free hash router
Decision: Six pages do not justify a router dependency; `#/instances/<id>` works on any static host.
