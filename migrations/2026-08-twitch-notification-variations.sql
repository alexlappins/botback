-- Twitch notification variations + offline notices (правки §1/§7/§8).
ALTER TABLE stream_subscriptions
  ADD COLUMN IF NOT EXISTS format VARCHAR(8) NOT NULL DEFAULT 'embed',
  ADD COLUMN IF NOT EXISTS embed_json JSONB,
  ADD COLUMN IF NOT EXISTS buttons JSONB,
  ADD COLUMN IF NOT EXISTS image_url TEXT,
  ADD COLUMN IF NOT EXISTS offline_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS offline_template TEXT;
