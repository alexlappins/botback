-- Dev panel stage 6: system logs, error grouping, integration logs, retention.
--
-- system_logs is PARTITIONED BY month: dropping a partition is instant, while
-- deleting millions of rows would need a vacuum afterwards. Per-level TTL still
-- runs as a DELETE inside recent partitions, because debug and error have very
-- different lifetimes and one partition holds both.
-- Self-healing: TypeORM's synchronize:true creates system_logs as an ORDINARY
-- table if the app starts before this migration runs. In that case CREATE TABLE
-- IF NOT EXISTS below would silently skip and partitioning would never happen.
-- So: detect a non-partitioned system_logs, move it aside, and let the rest of
-- this file build the partitioned one. Rows are carried over afterwards.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'system_logs' AND relkind = 'r') THEN
    RAISE NOTICE 'system_logs exists unpartitioned — converting';
    ALTER TABLE system_logs RENAME TO system_logs_unpartitioned;
    -- Indexes travel with the table and would collide with the new ones.
    ALTER INDEX IF EXISTS system_logs_created_idx RENAME TO system_logs_unpart_created_idx;
    ALTER INDEX IF EXISTS system_logs_level_idx   RENAME TO system_logs_unpart_level_idx;
    ALTER INDEX IF EXISTS system_logs_module_idx  RENAME TO system_logs_unpart_module_idx;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS system_logs (
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  level      VARCHAR(8)  NOT NULL,
  module     VARCHAR(64),
  message    TEXT        NOT NULL,
  stack      TEXT,
  trace_id   VARCHAR(64),
  guild_id   VARCHAR(32),
  user_id    VARCHAR(32),
  context    JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS system_logs_created_idx ON system_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS system_logs_level_idx   ON system_logs (level, created_at DESC);
CREATE INDEX IF NOT EXISTS system_logs_module_idx  ON system_logs (module, created_at DESC);

-- Bootstrap partitions for the current and next month; the nightly job keeps
-- creating them from here on.
DO $$
DECLARE
  start_ts TIMESTAMPTZ := date_trunc('month', NOW());
  i INT;
  part_start TIMESTAMPTZ;
  part_end TIMESTAMPTZ;
  part_name TEXT;
BEGIN
  FOR i IN 0..1 LOOP
    part_start := start_ts + (i || ' month')::INTERVAL;
    part_end := part_start + INTERVAL '1 month';
    part_name := 'system_logs_' || to_char(part_start, 'YYYY_MM');
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF system_logs FOR VALUES FROM (%L) TO (%L)',
      part_name, part_start, part_end
    );
  END LOOP;
END $$;

-- Carry over rows from the pre-partition table, then drop it. Only rows that
-- fall inside an existing partition are copied; anything older is past its TTL
-- anyway and would otherwise abort the insert.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'system_logs_unpartitioned') THEN
    INSERT INTO system_logs (id, level, module, message, stack, trace_id, guild_id, user_id, context, created_at)
    SELECT id, level, module, message, stack, trace_id, guild_id, user_id, context, created_at
      FROM system_logs_unpartitioned
     WHERE created_at >= date_trunc('month', NOW());
    DROP TABLE system_logs_unpartitioned;
    RAISE NOTICE 'system_logs converted to partitioned';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS error_groups (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint   VARCHAR(64) NOT NULL UNIQUE,
  type          VARCHAR(128) NOT NULL,
  module        VARCHAR(64)  NOT NULL,
  message       TEXT         NOT NULL,
  stack         TEXT,
  count         INT          NOT NULL DEFAULT 0,
  guild_ids     TEXT[]       NOT NULL DEFAULT '{}',
  status        VARCHAR(16)  NOT NULL DEFAULT 'new',
  first_seen_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  assigned_to   VARCHAR(32),
  note          TEXT,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS error_groups_last_seen_idx ON error_groups (last_seen_at DESC);

CREATE TABLE IF NOT EXISTS stripe_webhook_logs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     VARCHAR(128) NOT NULL,
  event_type   VARCHAR(64)  NOT NULL,
  status       VARCHAR(16)  NOT NULL DEFAULT 'received',
  error        TEXT,
  payload      JSONB        NOT NULL,
  processed_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS stripe_webhook_logs_event_idx   ON stripe_webhook_logs (event_id);
CREATE INDEX IF NOT EXISTS stripe_webhook_logs_created_idx ON stripe_webhook_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS discord_api_logs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           VARCHAR(16)  NOT NULL,
  route          VARCHAR(256) NOT NULL,
  method         VARCHAR(8),
  status         INT,
  retry_after_ms INT,
  global         BOOLEAN      NOT NULL DEFAULT FALSE,
  message        TEXT,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS discord_api_logs_created_idx ON discord_api_logs (created_at DESC);
