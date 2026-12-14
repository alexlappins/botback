/** Allowed values for the card style settings; anything else falls back to the default. */
export const RANK_CARD_STYLES = ['classic', 'sheet'] as const;
export const CARD_FONTS = ['inter', 'fredoka'] as const;

export function normRankCardStyle(v: unknown): string {
  return (RANK_CARD_STYLES as readonly string[]).includes(v as string) ? (v as string) : 'classic';
}

export function normCardFont(v: unknown): string {
  return (CARD_FONTS as readonly string[]).includes(v as string) ? (v as string) : 'inter';
}
