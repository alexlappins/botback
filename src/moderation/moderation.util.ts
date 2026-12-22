/** "10m" | "2h" | "1d" | "1w" | "90" (minutes) → minutes, or null when invalid. */
export function parseDuration(input: string | null | undefined): number | null {
  if (!input) return null;
  const m = String(input).trim().toLowerCase().match(/^(\d{1,5})\s*(m|min|h|d|w)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? 'm';
  const mult = unit === 'h' ? 60 : unit === 'd' ? 1440 : unit === 'w' ? 10080 : 1;
  const v = n * mult;
  return v > 0 ? v : null;
}
