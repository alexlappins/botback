-- Dev panel stage 1: whitelist, roles, 2FA, audit trail.
CREATE TABLE IF NOT EXISTS dev_users (
  discord_id      VARCHAR(32) PRIMARY KEY,
  display_name    VARCHAR(128),
  role            VARCHAR(16) NOT NULL DEFAULT 'support',
  enabled         BOOLEAN     NOT NULL DEFAULT TRUE,
  totp_secret_enc TEXT,
  totp_enabled    BOOLEAN     NOT NULL DEFAULT FALSE,
  last_login_at   TIMESTAMPTZ,
  added_by        VARCHAR(32),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only: no UPDATE/DELETE path exists in the API by design.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id     VARCHAR(32)  NOT NULL,
  actor_name   VARCHAR(128),
  actor_role   VARCHAR(16),
  action       VARCHAR(64)  NOT NULL,
  object_type  VARCHAR(32),
  object_id    VARCHAR(128),
  object_label VARCHAR(256),
  value_before JSONB,
  value_after  JSONB,
  ip           VARCHAR(64),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_log_actor_idx   ON admin_audit_log (actor_id, created_at DESC);
