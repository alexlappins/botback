-- Dev panel stage 2: business event feed + precomputed metrics.
CREATE TABLE IF NOT EXISTS bot_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         VARCHAR(32)  NOT NULL,
  guild_id     VARCHAR(32),
  guild_name   VARCHAR(256),
  member_count INT,
  user_id      VARCHAR(32),
  user_tag     VARCHAR(128),
  amount       INT,
  currency     VARCHAR(8),
  source       VARCHAR(64),
  meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bot_events_created_idx      ON bot_events (created_at DESC);
CREATE INDEX IF NOT EXISTS bot_events_kind_created_idx ON bot_events (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_events_guild_idx        ON bot_events (guild_id, created_at DESC);

-- One row per day; every metric column is nullable so new metrics need no backfill.
CREATE TABLE IF NOT EXISTS bot_metric_daily (
  day            DATE PRIMARY KEY,
  guilds         INT,
  reach          INT,
  unique_users   INT,
  installs       INT,
  uninstalls     INT,
  active_guilds  INT,
  premium_active INT,
  mrr_cents      INT,
  commands       INT,
  errors         INT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_user_activity (
  user_id       VARCHAR(32) PRIMARY KEY,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_guild_activity (
  guild_id       VARCHAR(32) PRIMARY KEY,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  commands_total INT NOT NULL DEFAULT 0
);

-- Stage 3: blocked guilds and users.
CREATE TABLE IF NOT EXISTS blocked_guilds (
  guild_id   VARCHAR(32) PRIMARY KEY,
  guild_name VARCHAR(256),
  reason     TEXT,
  blocked_by VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS blocked_users (
  user_id    VARCHAR(32) PRIMARY KEY,
  user_tag   VARCHAR(128),
  reason     TEXT,
  blocked_by VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
