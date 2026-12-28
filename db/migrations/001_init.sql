-- Up Migration
-- FlowForge schema: every tenant-owned table carries tenant_id and is protected by
-- Row-Level Security keyed on the transaction-local setting app.tenant_id
-- (set by withTenantTx via set_config(..., true) == SET LOCAL).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Group roles (NOLOGIN). Services log in with members of these roles (created by scripts/migrate.ts).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'queue_role') THEN
    CREATE ROLE queue_role NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- Returns the tenant of the current transaction, or NULL when unset (=> RLS matches nothing).
CREATE OR REPLACE FUNCTION ff_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,40}$'),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  email          text NOT NULL,
  password_hash  text NOT NULL,
  name           text NOT NULL,
  manager_id     uuid REFERENCES users(id),
  roles          text[] NOT NULL DEFAULT '{employee}',
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);
CREATE INDEX users_tenant_manager ON users(tenant_id, manager_id);

CREATE TABLE refresh_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL REFERENCES users(id),
  token_hash   text NOT NULL UNIQUE,
  family_id    uuid NOT NULL,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  replaced_by  uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family ON refresh_tokens(family_id);

CREATE TABLE workflow_definitions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  key           text NOT NULL,
  version       int  NOT NULL CHECK (version > 0),
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  definition    jsonb NOT NULL,
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  UNIQUE (tenant_id, key, version)
);

CREATE TABLE workflow_instances (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  definition_id       uuid NOT NULL REFERENCES workflow_definitions(id),
  status              text NOT NULL CHECK (status IN ('RUNNING','WAITING','COMPLETED','FAILED','COMPENSATING','CANCELLED')),
  input               jsonb NOT NULL DEFAULT '{}',
  vars                jsonb NOT NULL DEFAULT '{}',
  step_outputs        jsonb NOT NULL DEFAULT '{}',
  -- engine bookkeeping: per-step visit counters, parallel join state, compensation cursor
  context             jsonb NOT NULL DEFAULT '{}',
  current_steps       text[] NOT NULL DEFAULT '{}',
  error               text,
  started_by          uuid REFERENCES users(id),
  started_at          timestamptz NOT NULL,
  ended_at            timestamptz,
  updated_at          timestamptz NOT NULL,
  parent_instance_id  uuid REFERENCES workflow_instances(id),
  parent_step_id      text,
  version             int NOT NULL DEFAULT 0
);
CREATE INDEX workflow_instances_tenant_status ON workflow_instances(tenant_id, status, started_at DESC);

CREATE TABLE tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  instance_id      uuid NOT NULL REFERENCES workflow_instances(id),
  step_id          text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('EXECUTE','COMPENSATE','JOIN')),
  attempt          int  NOT NULL DEFAULT 1,
  max_attempts     int  NOT NULL DEFAULT 1,
  status           text NOT NULL DEFAULT 'READY' CHECK (status IN ('READY','RUNNING','DONE','FAILED','DEAD')),
  run_after        timestamptz NOT NULL,
  locked_by        text,
  locked_until     timestamptz,
  idempotency_key  text NOT NULL UNIQUE,
  payload          jsonb NOT NULL DEFAULT '{}',
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_ready ON tasks(run_after) WHERE status = 'READY';
CREATE INDEX tasks_running_lease ON tasks(locked_until) WHERE status = 'RUNNING';
CREATE INDEX tasks_instance ON tasks(instance_id);

CREATE TABLE human_tasks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  instance_id       uuid NOT NULL REFERENCES workflow_instances(id),
  step_id           text NOT NULL,
  title             text NOT NULL,
  assignee_user_id  uuid REFERENCES users(id),
  assignee_role     text,
  status            text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','ESCALATED','CANCELLED')),
  form              jsonb NOT NULL DEFAULT '{}',
  outcomes          text[] NOT NULL,
  outcome           text,
  decision          jsonb,
  decided_by        uuid REFERENCES users(id),
  decided_at        timestamptz,
  due_at            timestamptz,
  escalation_level  int NOT NULL DEFAULT 0,
  visit             int NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL,
  CHECK (assignee_user_id IS NOT NULL OR assignee_role IS NOT NULL)
);
CREATE INDEX human_tasks_inbox_user ON human_tasks(tenant_id, assignee_user_id) WHERE status IN ('OPEN','ESCALATED');
CREATE INDEX human_tasks_inbox_role ON human_tasks(tenant_id, assignee_role) WHERE status IN ('OPEN','ESCALATED');
CREATE UNIQUE INDEX human_tasks_once_per_visit ON human_tasks(instance_id, step_id, visit);

CREATE TABLE timers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  instance_id    uuid NOT NULL REFERENCES workflow_instances(id),
  step_id        text NOT NULL,
  human_task_id  uuid REFERENCES human_tasks(id),
  purpose        text NOT NULL CHECK (purpose IN ('SLA','WAIT')),
  fire_at        timestamptz NOT NULL,
  fired          boolean NOT NULL DEFAULT false,
  fired_at       timestamptz,
  cancelled      boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX timers_due ON timers(fire_at) WHERE NOT fired AND NOT cancelled;

CREATE TABLE step_executions (
  id               bigserial PRIMARY KEY,   -- monotonically increasing => completion order (used by compensation)
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  instance_id      uuid NOT NULL REFERENCES workflow_instances(id),
  task_id          uuid REFERENCES tasks(id),
  step_id          text NOT NULL,
  step_type        text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('EXECUTE','COMPENSATE','JOIN','HUMAN','TIMER','SYSTEM')),
  attempt          int  NOT NULL DEFAULT 1,
  status           text NOT NULL CHECK (status IN ('SUCCEEDED','FAILED','RETRYING','SKIPPED')),
  input            jsonb,
  output           jsonb,
  error            text,
  worker_id        text,
  idempotency_key  text,
  started_at       timestamptz NOT NULL,
  ended_at         timestamptz NOT NULL
);
CREATE INDEX step_executions_instance ON step_executions(instance_id, id);
-- A task's result can be committed at most once: proof of "exactly-once commit".
CREATE UNIQUE INDEX step_executions_one_success_per_task ON step_executions(task_id) WHERE status = 'SUCCEEDED' AND task_id IS NOT NULL;

CREATE TABLE instance_events (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  instance_id  uuid NOT NULL REFERENCES workflow_instances(id),
  type         text NOT NULL,
  data         jsonb NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL
);
CREATE INDEX instance_events_instance ON instance_events(instance_id, id);

CREATE TABLE files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  filename      text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    int  NOT NULL,
  sha256        text NOT NULL,
  storage_path  text NOT NULL,
  uploaded_by   uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  actor_id    uuid,
  action      text NOT NULL,
  entity      text NOT NULL,
  entity_id   text,
  details     jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_at ON audit_log(tenant_id, at DESC);

-- Append-only audit trail, enforced even against the owner.
CREATE OR REPLACE FUNCTION ff_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION ff_audit_immutable();

-- ---------- Row-Level Security ----------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants USING (id = ff_current_tenant()) WITH CHECK (id = ff_current_tenant());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users','refresh_tokens','workflow_definitions','workflow_instances','tasks','human_tasks',
                           'timers','step_executions','instance_events','files','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = ff_current_tenant()) WITH CHECK (tenant_id = ff_current_tenant())', t);
  END LOOP;
END
$$;

-- ---------- Privileges (least privilege; no BYPASSRLS anywhere) ----------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user, queue_role;
GRANT SELECT ON tenants TO app_user;
GRANT SELECT, INSERT, UPDATE ON users, refresh_tokens, workflow_definitions, workflow_instances, tasks,
  human_tasks, timers, files TO app_user;
GRANT SELECT, INSERT ON step_executions, instance_events, audit_log TO app_user;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_user;
GRANT EXECUTE ON FUNCTION ff_current_tenant() TO app_user, queue_role;

-- Down Migration
DROP TABLE IF EXISTS audit_log, files, instance_events, step_executions, timers, human_tasks, tasks,
  workflow_instances, workflow_definitions, refresh_tokens, users, tenants CASCADE;
DROP FUNCTION IF EXISTS ff_audit_immutable();
DROP FUNCTION IF EXISTS ff_current_tenant();
