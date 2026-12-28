# FlowForge — Architecture Specification

## 1. Overview
```
 React app (designer, inbox, instances, admin)
        │ REST + SSE (live instance updates)
        ▼
 ┌──────────── api (Fastify) ─────────────┐        ┌──────────── worker ×N ─────────────┐
 │ auth (JWT) → tenant ctx → RBAC        │        │ loop: claim tasks (SKIP LOCKED)     │
 │ definitions CRUD + validate + publish │        │ → execute step handler              │
 │ instances start/cancel/signal         │        │ → commit result + next tasks (1 tx) │
 │ human tasks inbox / decide            │        │ handlers: http, email, script(expr),│
 │ audit, metrics                        │        │ ai_extract, set_vars, compensation  │
 └───────────────┬───────────────────────┘        └───────────────┬────────────────────┘
                 │                                                 │
                 ▼                                                 ▼
          PostgreSQL 16: definitions, instances, tasks (queue), timers, human_tasks,
                         step_executions (history), audit_log  — all with tenant_id + RLS
                 ▲
 scheduler (in worker process, leader via pg_try_advisory_lock): fires due timers → tasks
 fake-hrms service (for demos/tests): leave balances, laptop orders; idempotency-key aware; records every effect
 Mailpit (SMTP sink) · Jaeger · Prometheus/Grafana
```

## 2. Workflow DSL (JSON, validated with Zod)
```json
{
  "key": "leave_request", "name": "Leave Request", "version": 3,
  "input_schema": { "type": "object", "properties": { "employee_id": {"type":"string"}, "days": {"type":"number"}, "reason": {"type":"string"} }, "required": ["employee_id","days"] },
  "start": "manager_approval",
  "steps": {
    "manager_approval": { "type": "human_task", "assignee": { "role": "manager_of", "of": "$.input.employee_id" },
        "form": { "fields": [{"name":"comment","type":"text"}] }, "outcomes": ["approved","rejected"],
        "sla": { "after": "PT48H", "action": "escalate", "to": { "role": "skip_level_of", "of": "$.input.employee_id" } },
        "next": { "approved": "check_long_leave", "rejected": "notify_rejected" } },
    "check_long_leave": { "type": "condition", "expr": { ">": [ { "var": "input.days" }, 5 ] }, "next": { "true": "hr_approval", "false": "deduct_balance" } },
    "hr_approval": { "type": "human_task", "assignee": { "role": "hr" }, "outcomes": ["approved","rejected"], "next": { "approved": "deduct_balance", "rejected": "notify_rejected" } },
    "deduct_balance": { "type": "http", "method": "POST", "url": "${env.HRMS_URL}/leave-balance/deduct",
        "body": { "employee_id": "$.input.employee_id", "days": "$.input.days" },
        "retry": { "max_attempts": 5, "backoff": "exponential", "initial": "PT2S" },
        "compensate": "restore_balance", "next": "parallel_notify" },
    "parallel_notify": { "type": "parallel", "branches": ["email_employee", "notify_payroll"], "join": "all", "next": "end" },
    "email_employee": { "type": "email", "to": "$.vars.employee_email", "template": "leave_approved" },
    "notify_payroll": { "type": "http", "method": "POST", "url": "${env.HRMS_URL}/payroll/events" },
    "restore_balance": { "type": "http", "method": "POST", "url": "${env.HRMS_URL}/leave-balance/restore" },
    "notify_rejected": { "type": "email", "to": "...", "template": "leave_rejected", "next": "end" },
    "end": { "type": "end" }
  }
}
```
Step types: `human_task`, `condition` (JSONLogic), `http`, `email`, `set_vars` (JSONLogic assignments), `timer` (`wait: PT1H` or until expression), `parallel` (fork/join all|any), `ai_extract` (file → JSON per schema), `subworkflow` (stretch), `end`.
Expressions: JSONLogic (`json-logic-js`) and JSONPath-like `$.input.x`, `$.vars.y`, `$.steps.<id>.output.z` resolution. **No `eval`.**
Validator checks: start exists, all `next` targets exist, no unreachable steps, outcomes covered, parallel branches end in join, compensations exist, cycles only allowed through human/timer steps (prevents infinite busy loops).

## 3. Data model
```sql
-- every table has tenant_id UUID NOT NULL + RLS policy:  USING (tenant_id = current_setting('app.tenant_id')::uuid)
tenants(id, name, created_at)
users(id, tenant_id, email, password_hash, name, manager_id, roles TEXT[])
workflow_definitions(id, tenant_id, key, version, status DRAFT|PUBLISHED|ARCHIVED, definition JSONB, created_by, created_at, UNIQUE(tenant_id,key,version))
workflow_instances(id, tenant_id, definition_id, status RUNNING|WAITING|COMPLETED|FAILED|COMPENSATING|CANCELLED, input JSONB, vars JSONB, current_steps TEXT[], started_by, started_at, ended_at, version INT)
tasks(id, tenant_id, instance_id, step_id, kind EXECUTE|COMPENSATE|JOIN, attempt INT, status READY|RUNNING|DONE|FAILED|DEAD, run_after TIMESTAMPTZ, locked_by TEXT, locked_until TIMESTAMPTZ, idempotency_key TEXT UNIQUE, created_at)
  INDEX ON tasks(run_after) WHERE status='READY'
timers(id, tenant_id, instance_id, step_id, purpose SLA|WAIT, fire_at, fired BOOLEAN)
human_tasks(id, tenant_id, instance_id, step_id, assignee_user_id, assignee_role, status OPEN|DONE|ESCALATED|CANCELLED, form JSONB, outcome TEXT, decision JSONB, decided_by, due_at, created_at)
step_executions(id, tenant_id, instance_id, step_id, attempt, status, input JSONB, output JSONB, error TEXT, started_at, ended_at)   -- history timeline
audit_log(id BIGSERIAL, tenant_id, actor_id, action, entity, entity_id, details JSONB, at)   -- INSERT only (revoke UPDATE/DELETE)
```
Note: worker connects with a role that has BYPASSRLS **disabled**; it sets `app.tenant_id` per task inside the transaction (`SET LOCAL`).

## 4. Engine algorithm
```
worker loop:
  BEGIN
    SELECT * FROM tasks WHERE status='READY' AND run_after<=now()
      ORDER BY run_after LIMIT 10 FOR UPDATE SKIP LOCKED      (worker uses a privileged queue role for this one query, returns tenant ids)
    UPDATE tasks SET status='RUNNING', locked_by=$me, locked_until=now()+interval '60s'
  COMMIT
  for each task (concurrency limit 10):
    heartbeat: extend locked_until every 20 s while running
    result = handler.execute(step, context, idempotency_key = sha256(instance_id + step_id + kind))
    BEGIN; SET LOCAL app.tenant_id
      verify task still owned by me (locked_by=$me AND status='RUNNING') else abort (someone took over)
      insert step_executions; apply output to instance vars
      compute next steps (condition eval / outcomes / parallel fork / join counting)
      insert next tasks/timers/human_tasks; update instance (optimistic version)
      mark task DONE
    COMMIT
  on retryable error: task READY with run_after = backoff(attempt) and attempt+1; after max → FAILED → trigger compensation
reaper (every 15 s): tasks RUNNING with locked_until < now() → READY (attempt unchanged; idempotency key unchanged)
scheduler (leader via pg_try_advisory_lock): due timers → tasks (SLA escalation, wait completion)
compensation: walk completed steps with `compensate` in reverse completion order, enqueue COMPENSATE tasks sequentially; instance status COMPENSATING → FAILED (compensated)
join: parallel branch ends enqueue JOIN task; join counts completed branches with SELECT ... FOR UPDATE on instance row
```

## 5. API (selected)
`POST /auth/login`, `POST /auth/refresh`
`GET/POST /definitions`, `PUT /definitions/:id` (draft), `POST /definitions/:id/validate`, `POST /definitions/:id/publish`
`POST /instances {definition_key, input}`, `GET /instances?status=`, `GET /instances/:id` (timeline), `POST /instances/:id/cancel`, `GET /instances/:id/events` (SSE)
`GET /inbox` (my human tasks), `POST /human-tasks/:id/decide {outcome, data}`
`POST /files` (upload receipt for ai_extract; stored on disk/MinIO)
`GET /audit?entity=&from=`; admin: `POST /tenants`, `POST /users`
RBAC: admin (all), designer (definitions), approver (inbox), employee (start allowed workflows, see own instances).

## 6. Frontend pages
Login · Designer (React Flow canvas, palette of step types, side panel form per step generated from Zod schema, validate/publish, version list) · Start workflow (form from input_schema) · Inbox (cards with SLA countdown, approve/reject with comment) · Instances (list + timeline view with step durations, retries, compensation shown) · Admin (users, roles, audit viewer).

## 7. Metrics
`ff_tasks_claimed_total`, `ff_task_duration_seconds{step_type}`, `ff_task_retries_total`, `ff_queue_depth`, `ff_queue_lag_seconds` (now − oldest READY run_after), `ff_instances{status}`, `ff_sla_escalations_total`, `ff_compensations_total`.

## 8. Layout (pnpm monorepo)
```
flowforge/
├── packages/dsl (Zod schemas, validator, expression utils — shared FE/BE)
├── apps/api, apps/worker, apps/web, apps/fake-hrms
├── db/migrations (SQL, node-pg-migrate)
├── tests/chaos (crash test runner), tests/e2e (Playwright)
├── infra/docker-compose.yml (postgres, mailpit, jaeger, prometheus, grafana)
└── docs/
```

---

## 9. Implementation notes (what was built, and where it differs from the sketch above)

Decisions are recorded as ADRs in [DECISIONS.md](DECISIONS.md); the main points:

- **Engine location.** The state machine, worker loop, scheduler and handlers live in
  `packages/engine` (shared by `apps/api` and `apps/worker`); `packages/dsl` holds every schema.
- **Data model additions.** `tenants.slug` (login by tenant slug), `refresh_tokens`, `files`,
  `instance_events` (SSE feed), `ff_dev_clock` (dev fast-forward). `workflow_instances` adds
  `step_outputs` (`$.steps.<id>.output`), `context` (per-step visit counters, join state, compensation
  cursor), `error`, `parent_instance_id/parent_step_id` (subworkflows). `tasks` adds `max_attempts`,
  `payload`, `last_error`; `timers` adds `human_task_id`, `cancelled`; `human_tasks` adds `title`,
  `outcomes`, `escalation_level`, `visit`; `step_executions` adds `kind`, `step_type`, `worker_id`,
  `idempotency_key`, `task_id` (unique per successful task).
- **Queue role.** Instead of a privileged role running ad-hoc SQL, the only cross-tenant operations
  are `SECURITY DEFINER` functions (`ff_claim_tasks`, `ff_reap_expired_leases`, `ff_due_timers`,
  `ff_queue_stats`, `ff_instance_counts`) executable by `queue_role` (ADR-002).
- **Attempts.** As specified, `attempt` increments only when a retry is scheduled; the reaper leaves
  it unchanged. Defaults: http/email/ai_extract 3 attempts, pure steps 1, compensations ≥ 5.
- **Joins.** A branch tail (step without `next` inside a branch) enqueues one JOIN task per branch;
  JOIN processing locks the instance `FOR UPDATE`, records the arrival and continues to the parallel
  step's `next` when all (or, for `any`, the first) branches arrived. `any` cancels the other
  branches' pending tasks, human tasks and timers; late arrivals are recorded as `SKIPPED`.
- **SLA escalation** reassigns the task (`ESCALATED`, `escalation_level+1`), writes an audit row, and
  enqueues a notification task with its own idempotency key. `action: auto_outcome` decides instead.
- **Expressions.** An in-house, allow-listed JSONLogic evaluator (ADR-005); `${env.NAME}` is limited
  to `FF_WORKFLOW_ENV`, and http steps can only call `FF_HTTP_ALLOWED_HOSTS` (SSRF guard).
- **SQL access** uses `pg` with parameterised SQL and a migrator compatible with node-pg-migrate's
  SQL format (ADR-004).
- **Tracing.** OpenTelemetry auto-instrumentation (HTTP, pg) is enabled by setting
  `OTEL_EXPORTER_OTLP_ENDPOINT`; structured logs carry `instance_id`, `task_id`, `worker_id`.
