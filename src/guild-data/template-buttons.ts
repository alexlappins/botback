import { BadRequestException } from '@nestjs/common';
import type { Guild } from 'discord.js';

export const MAX_TEMPLATE_BUTTONS = 3;

export interface TemplateButton {
  label: string;
  url: string;
  emoji?: string | null;
  /** Stored for forward-compat; Discord forces style 5 (Link) for URL buttons. */
  style?: number;
}

const URL_RE = /^(https?:\/\/|discord:\/\/)/i;
/** <a:name:id> / <:name:id> — custom guild emoji reference. */
const CUSTOM_EMOJI_RE = /^<a?:([\w~]+):(\d+)>$/;

/**
 * Validate + normalise the buttons attached to a message template.
 * All template buttons are URL (Link) buttons — interactive custom_id buttons
 * are a separate module and are preserved untouched (see mergeButtonRows).
 */
export function validateTemplateButtons(raw: unknown, guild?: Guild | null): TemplateButton[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('buttons must be an array');
  if (raw.length > MAX_TEMPLATE_BUTTONS) {
    throw new BadRequestException(`Maximum ${MAX_TEMPLATE_BUTTONS} buttons per template`);
  }

  return raw.map((item, i) => {
    const b = (item ?? {}) as Record<string, unknown>;
    const label = (b.label ?? '').toString().trim();
    if (!label) throw new BadRequestException(`Button ${i + 1}: label is required`);
    if (label.length > 80) throw new BadRequestException(`Button ${i + 1}: label is longer than 80 characters`);

    const url = (b.url ?? '').toString().trim();
    if (!URL_RE.test(url)) {
      throw new BadRequestException(`Button ${i + 1}: URL must start with http://, https:// or discord://`);
    }

    let emoji: string | null = null;
    const rawEmoji = b.emoji ? b.emoji.toString().trim() : '';
    if (rawEmoji) {
      const custom = CUSTOM_EMOJI_RE.exec(rawEmoji);
      if (custom) {
        // Custom emoji must live on this guild — Discord rejects foreign ones.
        if (guild && !guild.emojis.cache.has(custom[2])) {
          throw new BadRequestException(`Button ${i + 1}: custom emoji is not from this server`);
        }
        emoji = rawEmoji;
      } else if ([...rawEmoji].length <= 4) {
        emoji = rawEmoji; // unicode emoji (may be multi-codepoint)
      } else {
        throw new BadRequestException(`Button ${i + 1}: invalid emoji`);
      }
    }

    return { label, url, emoji, style: 5 };
  });
}

/**
 * Equal-width buttons: Discord has no width control, so labels are padded
 * with spaces to the longest one. Only applied on send — the stored label
 * stays exactly what the admin typed.
 */
export function equalizeLabels(buttons: TemplateButton[]): TemplateButton[] {
  if (buttons.length < 2) return buttons;
  const longest = Math.max(...buttons.map((b) => b.label.length));
  return buttons.map((b) => {
    const missing = longest - b.label.length;
    if (missing <= 0) return b;
    const left = Math.floor(missing / 2);
    const right = missing - left;
    return { ...b, label: `${' '.repeat(left)}${b.label}${' '.repeat(right)}` };
  });
}

/** Template buttons → a Discord action row payload. */
export function buttonsToRow(buttons: TemplateButton[]): Record<string, unknown> | null {
  if (!buttons.length) return null;
  return {
    type: 1,
    components: buttons.map((b) => ({
      type: 2,
      style: 5, // Link — enforced by Discord for URL buttons
      label: b.label,
      url: b.url,
      ...(b.emoji ? { emoji: parseEmoji(b.emoji) } : {}),
    })),
  };
}

function parseEmoji(raw: string): Record<string, unknown> {
  const custom = CUSTOM_EMOJI_RE.exec(raw);
  if (custom) return { name: custom[1], id: custom[2], animated: raw.startsWith('<a:') };
  return { name: raw };
}

/** Link buttons stored on a template row (for the dashboard editor). */
export function extractLinkButtons(componentsJson: unknown[] | null | undefined): TemplateButton[] {
  const out: TemplateButton[] = [];
  for (const row of componentsJson ?? []) {
    const comps = (row as { components?: unknown[] })?.components ?? [];
    for (const c of comps) {
      const b = c as Record<string, unknown>;
      if (!b?.url) continue;
      out.push({
        label: String(b.label ?? ''),
        url: String(b.url),
        emoji: b.emoji ? emojiToString(b.emoji as Record<string, unknown>) : null,
        style: 5,
      });
    }
  }
  return out.slice(0, MAX_TEMPLATE_BUTTONS);
}

function emojiToString(e: Record<string, unknown>): string {
  if (e.id) return `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`;
  return String(e.name ?? '');
}

/**
 * Replace ONLY the link buttons, keeping interactive (custom_id) rows exactly
 * as they are — those belong to the self-role module and must survive an edit
 * from the template editor.
 */
export function mergeButtonRows(
  existing: unknown[] | null | undefined,
  linkButtons: TemplateButton[],
): unknown[] | null {
  const kept: unknown[] = [];
  for (const row of existing ?? []) {
    const comps = ((row as { components?: unknown[] })?.components ?? []).filter(
      (c) => !(c as Record<string, unknown>)?.url,
    );
    if (comps.length) kept.push({ type: 1, components: comps });
  }
  const linkRow = buttonsToRow(linkButtons);
  const merged = [...(linkRow ? [linkRow] : []), ...kept];
  return merged.length ? merged : null;
}
