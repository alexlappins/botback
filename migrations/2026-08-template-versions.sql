-- Dev panel stage 4: template versioning.
-- A snapshot per publish, and a pin on every purchase so editing a published
-- template can never change what an existing buyer already paid for.
CREATE TABLE IF NOT EXISTS template_versions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id UUID NOT NULL,
  version     INT  NOT NULL,
  snapshot    JSONB NOT NULL,
  note        TEXT,
  created_by  VARCHAR(32),
  summary     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS template_versions_template_idx ON template_versions (template_id, version DESC);

ALTER TABLE purchases
  ADD COLUMN IF NOT EXISTS template_version_id UUID;
