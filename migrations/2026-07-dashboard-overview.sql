-- Dashboard Overview collectors: invite attribution, emoji usage, daily
-- message counters. TypeORM synchronize creates these; file documents schema.

CREATE TABLE IF NOT EXISTS invite_attribution (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id    varchar(32) NOT NULL,
  user_id     varchar(32) NOT NULL,
  invite_code varchar(32) NOT NULL,
  inviter_id  varchar(32),
  inviter_tag varchar(64),
  joined_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invite_attribution_guild_idx ON invite_attribution (guild_id, joined_at);

CREATE TABLE IF NOT EXISTS emoji_usage (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id   varchar(32) NOT NULL,
  emoji_key  varchar(64) NOT NULL,
  emoji_name varchar(64) NOT NULL,
  is_custom  boolean NOT NULL DEFAULT false,
  display    varchar(96) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS emoji_usage_guild_created_idx ON emoji_usage (guild_id, created_at);

CREATE TABLE IF NOT EXISTS guild_message_stats (
  guild_id varchar(32) NOT NULL,
  day      varchar(10) NOT NULL,
  count    int NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, day)
);
