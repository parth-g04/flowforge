-- Up Migration
-- Cross-tenant queue operations. The worker must find READY tasks of *any* tenant, which RLS
-- (correctly) forbids for app_user. Instead of giving the worker BYPASSRLS, these narrowly-scoped
-- SECURITY DEFINER functions are the ONLY cross-tenant operations, and only queue_role may call them.
-- Everything else the worker does happens inside withTenantTx (SET LOCAL app.tenant_id).

-- Claim up to p_limit due tasks: SELECT ... FOR UPDATE SKIP LOCKED + lease, in one statement.
CREATE OR REPLACE FUNCTION ff_claim_tasks(p_worker text, p_limit int, p_now timestamptz, p_lease_seconds int)
RETURNS TABLE (id uuid, tenant_id uuid, instance_id uuid, step_id text, kind text, attempt int,
               max_attempts int, idempotency_key text, payload jsonb, run_after timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH claimable AS (
    SELECT t.id FROM tasks t
     WHERE t.status = 'READY' AND t.run_after <= p_now
     ORDER BY t.run_after
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE tasks t
     SET status = 'RUNNING', locked_by = p_worker,
         locked_until = p_now + make_interval(secs => p_lease_seconds), updated_at = p_now
    FROM claimable c
   WHERE t.id = c.id
  RETURNING t.id, t.tenant_id, t.instance_id, t.step_id, t.kind, t.attempt, t.max_attempts,
            t.idempotency_key, t.payload, t.run_after
$$;

-- Reaper: expired leases go back to READY. attempt and idempotency_key are unchanged on purpose:
-- the crashed run may already have produced its side effect, and the retry must reuse the same key.
CREATE OR REPLACE FUNCTION ff_reap_expired_leases(p_now timestamptz)
RETURNS TABLE (id uuid, tenant_id uuid, locked_by text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH expired AS (
    SELECT t.id, t.locked_by FROM tasks t
     WHERE t.status = 'RUNNING' AND t.locked_until < p_now
     FOR UPDATE SKIP LOCKED
  )
  UPDATE tasks t
     SET status = 'READY', locked_by = NULL, locked_until = NULL, updated_at = p_now
    FROM expired e
   WHERE t.id = e.id
  RETURNING t.id, t.tenant_id, e.locked_by
$$;

-- Due timers (ids + tenant only); the scheduler fires each one inside its tenant's transaction.
CREATE OR REPLACE FUNCTION ff_due_timers(p_now timestamptz, p_limit int)
RETURNS TABLE (id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.tenant_id FROM timers t
   WHERE NOT t.fired AND NOT t.cancelled AND t.fire_at <= p_now
   ORDER BY t.fire_at
   LIMIT p_limit
$$;

-- Aggregates for Prometheus gauges (no row data leaves the function).
CREATE OR REPLACE FUNCTION ff_queue_stats(p_now timestamptz)
RETURNS TABLE (ready bigint, running bigint, lag_seconds double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(*) FILTER (WHERE status = 'READY' AND run_after <= p_now),
         count(*) FILTER (WHERE status = 'RUNNING'),
         COALESCE(EXTRACT(EPOCH FROM (p_now - min(run_after) FILTER (WHERE status = 'READY' AND run_after <= p_now))), 0)::double precision
    FROM tasks
$$;

CREATE OR REPLACE FUNCTION ff_instance_counts()
RETURNS TABLE (status text, n bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT status, count(*) FROM workflow_instances GROUP BY status
$$;

-- Login needs tenant id from a slug before any tenant context exists.
CREATE OR REPLACE FUNCTION ff_tenant_by_slug(p_slug text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM tenants WHERE slug = p_slug
$$;

-- Platform operators create tenants (API restricts this to admins of the platform tenant).
CREATE OR REPLACE FUNCTION ff_create_tenant(p_slug text, p_name text)
RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO tenants (slug, name) VALUES (p_slug, p_name) RETURNING id
$$;

REVOKE ALL ON FUNCTION ff_claim_tasks(text, int, timestamptz, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION ff_reap_expired_leases(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION ff_due_timers(timestamptz, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION ff_queue_stats(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION ff_instance_counts() FROM PUBLIC;
REVOKE ALL ON FUNCTION ff_tenant_by_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ff_claim_tasks(text, int, timestamptz, int) TO queue_role;
GRANT EXECUTE ON FUNCTION ff_reap_expired_leases(timestamptz) TO queue_role;
GRANT EXECUTE ON FUNCTION ff_due_timers(timestamptz, int) TO queue_role;
GRANT EXECUTE ON FUNCTION ff_queue_stats(timestamptz) TO queue_role;
GRANT EXECUTE ON FUNCTION ff_instance_counts() TO queue_role;
GRANT EXECUTE ON FUNCTION ff_tenant_by_slug(text) TO app_user;
REVOKE ALL ON FUNCTION ff_create_tenant(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ff_create_tenant(text, text) TO app_user;

-- Down Migration
DROP FUNCTION IF EXISTS ff_claim_tasks(text, int, timestamptz, int);
DROP FUNCTION IF EXISTS ff_reap_expired_leases(timestamptz);
DROP FUNCTION IF EXISTS ff_due_timers(timestamptz, int);
DROP FUNCTION IF EXISTS ff_queue_stats(timestamptz);
DROP FUNCTION IF EXISTS ff_instance_counts();
DROP FUNCTION IF EXISTS ff_tenant_by_slug(text);
DROP FUNCTION IF EXISTS ff_create_tenant(text, text);
