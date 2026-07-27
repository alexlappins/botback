-- Message Templates: up to 3 link buttons (buttons TZ).
-- Buttons themselves live in guild_messages.components_json (already present);
-- only the "equal width" toggle needs a new column.
ALTER TABLE guild_messages
  ADD COLUMN IF NOT EXISTS button_equalize_width BOOLEAN NOT NULL DEFAULT FALSE;
