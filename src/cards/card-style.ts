/** Allowed values for the card style settings; anything else falls back to the default. */
export const RANK_CARD_STYLES = ['classic', 'sheet'] as const;
export const CARD_FONTS = ['inter', 'fredoka'] as const;

export function normRankCardStyle(v: unknown): string {
  return (RANK_CARD_STYLES as readonly string[]).includes(v as string) ? (v as string) : 'classic';
}

export function normCardFont(v: unknown): string {
  return (CARD_FONTS as readonly string[]).includes(v as string) ? (v as string) : 'inter';
}

/** Card colours for a server that has never touched its rank-card settings. */
export const DEFAULT_CARD_STYLE = {
  rankBgImageUrl: null,
  rankBgTallImageUrl: null,
  rankBgColor: '#1a1a1a',
  rankOverlayOpacity: 40,
  rankPrimaryTextColor: '#FFFFFF',
  rankSecondaryTextColor: '#B0B0B0',
  rankAccentColor: '#8b5cf6',
  rankProgressColor: '#8b5cf6',
  rankProgressBgColor: 'rgba(255,255,255,0.2)',
  rankCardFont: 'inter',
};
