-- Dev panel stage 5: promo codes, order flags, view counter.
CREATE TABLE IF NOT EXISTS promo_codes (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code           VARCHAR(64) NOT NULL UNIQUE,
  discount_type  VARCHAR(8)  NOT NULL DEFAULT 'percent',
  discount_value INT         NOT NULL,
  max_uses       INT,
  used_count     INT         NOT NULL DEFAULT 0,
  expires_at     TIMESTAMPTZ,
  product_id     UUID,
  active         BOOLEAN     NOT NULL DEFAULT TRUE,
  created_by     VARCHAR(32),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS promo_codes_code_idx ON promo_codes (code);

ALTER TABLE purchases
  ADD COLUMN IF NOT EXISTS promo_code      VARCHAR(64),
  ADD COLUMN IF NOT EXISTS discount_amount INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS flagged         BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS flag_reason     TEXT;

ALTER TABLE store_templates
  ADD COLUMN IF NOT EXISTS view_count INT NOT NULL DEFAULT 0;
