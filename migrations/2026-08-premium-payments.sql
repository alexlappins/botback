-- Premium payment ledger for the admin Sales view.
-- guild_subscriptions only holds current state, so historical questions
-- ("how many premium subs were sold in March") had no answer before this.
CREATE TABLE IF NOT EXISTS premium_payments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id     VARCHAR(32)  NOT NULL,
  guild_name   VARCHAR(256),
  provider     VARCHAR(16)  NOT NULL DEFAULT 'stripe',
  external_id  VARCHAR(128) UNIQUE,
  amount       INT          NOT NULL DEFAULT 0,
  currency     VARCHAR(8)   NOT NULL DEFAULT 'USD',
  period_end   TIMESTAMPTZ,
  kind         VARCHAR(16)  NOT NULL DEFAULT 'renewal',
  admin_name   VARCHAR(128),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS premium_payments_guild_idx ON premium_payments (guild_id);
CREATE INDEX IF NOT EXISTS premium_payments_created_idx ON premium_payments (created_at);
