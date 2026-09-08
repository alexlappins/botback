-- ТЗ №2: plain welcome image (attachment URL) on all variant tables.
-- Sent as a file so GIFs animate; one URL from our storage, never re-uploaded.
ALTER TABLE welcome_templates          ADD COLUMN IF NOT EXISTS attachment_url VARCHAR(1024);
ALTER TABLE goodbye_templates          ADD COLUMN IF NOT EXISTS attachment_url VARCHAR(1024);
ALTER TABLE template_welcome_variants  ADD COLUMN IF NOT EXISTS attachment_url VARCHAR(1024);
ALTER TABLE template_goodbye_variants  ADD COLUMN IF NOT EXISTS attachment_url VARCHAR(1024);
