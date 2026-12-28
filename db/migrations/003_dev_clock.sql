-- Up Migration
-- Shared clock offset for development/demo "fast-forward" (Phase 4). Every process with
-- FF_DEV_CLOCK=true adds this offset to the system time. Not tenant data => no tenant_id/RLS.
-- In production FF_DEV_CLOCK is unset and the table is never read.
CREATE TABLE ff_dev_clock (
  id         int PRIMARY KEY CHECK (id = 1),
  offset_ms  bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ff_dev_clock (id, offset_ms) VALUES (1, 0);
GRANT SELECT, UPDATE ON ff_dev_clock TO app_user;
GRANT SELECT ON ff_dev_clock TO queue_role;

-- Down Migration
DROP TABLE IF EXISTS ff_dev_clock;
