import { Injectable, Logger } from '@nestjs/common';
import { Client, type GuildMember, type Message } from 'discord.js';
import { Context, On } from 'necord';
import type { ContextOf } from 'necord';

import { SecurityBridge } from '../common/security-bridge.service';
import type { AutomodRule, AutomodRuleKey, ModSettings } from './entities/moderation.entities';
import { ModerationService } from './moderation.service';

const URL_RE = /\bhttps?:\/\/([^\s/<>]+)[^\s<>]*/gi;
const BARE_DOMAIN_RE = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|gg|io|ru|ua|xyz|link|ly|me|tv|co|app|site|shop|top|click))\b/gi;
const INVITE_RE = /(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg)\/([a-z0-9-]{2,32})/gi;
const CUSTOM_EMOJI_RE = /<a?:\w{2,32}:\d{17,20}>/g;
const UNICODE_EMOJI_RE = /\p{Extended_Pictographic}/gu;
const COMBINING_RE = /\p{M}/gu;

const RULE_REASON: Record<AutomodRuleKey, string> = {
  words: 'Blocked word',
  links: 'Link not allowed',
  invites: 'Server invite',
  spam: 'Message flood',
  dupes: 'Repeated message',
  mentions: 'Mass mentions',
  caps: 'Too many capital letters',
  emoji: 'Too many emoji',
  zalgo: 'Zalgo text',
  newacc: 'New account posting links',
};

/** Order matters: the first rule that fires handles the message. */
const ORDER: AutomodRuleKey[] = ['invites', 'words', 'mentions', 'spam', 'newacc', 'links', 'dupes', 'zalgo', 'caps', 'emoji'];

function hosts(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(URL_RE)) out.add(m[1].toLowerCase().replace(/^www\./, '').split(':')[0]);
  for (const m of text.matchAll(BARE_DOMAIN_RE)) out.add(m[1].toLowerCase().replace(/^www\./, ''));
  return [...out];
}

function hostAllowed(host: string, allow: string[]): boolean {
  return allow.some((a) => {
    const d = a.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    return d && (host === d || host.endsWith('.' + d));
  });
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING_RE, '')
    .replace(/[@4]/g, 'a')
    .replace(/0/g, 'o')
    .replace(/[1!|]/g, 'i')
    .replace(/3/g, 'e')
    .replace(/\$/g, 's');
}

/**
 * Message automod. Does nothing unless the owner turned moderation ON in the
 * dashboard. Staff, exempt roles/channels and bots are never touched.
 */
@Injectable()
export class AutomodListener {
  private readonly logger = new Logger(AutomodListener.name);
  private recent = new Map<string, number[]>(); // guild:user → timestamps
  private dupes = new Map<string, { text: string; at: number }[]>();
  private lastCase = new Map<string, number>();
  private inviteGuild = new Map<string, string | null>();

  constructor(
    private readonly mod: ModerationService,
    private readonly bridge: SecurityBridge,
    private readonly client: Client,
  ) {}

  @On('messageCreate')
  async onMessage(@Context() [message]: ContextOf<'messageCreate'>) {
    try {
      if (!message.inGuild() || message.author.bot || message.webhookId || message.system) return;
      const s = await this.mod.getSettings(message.guildId);
      if (!s.enabled) return;
      if (s.exemptChannelIds.includes(message.channelId)) return;
      const parentId = 'parentId' in message.channel ? message.channel.parentId : null;
      if (parentId && s.exemptChannelIds.includes(parentId)) return;
      const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
      if (!member) return;
      if (s.exemptRoleIds.some((r) => member.roles.cache.has(r))) return;
      if (await this.mod.staffLevel(member)) return;

      const hit = await this.check(message, member, s);
      if (!hit) return;
      await this.act(message, member, s, hit.rule, hit.key, hit.detail);
    } catch (e) {
      this.logger.warn(`automod failed: ${(e as Error).message}`);
    }
  }

  private async check(m: Message<true>, member: GuildMember, s: ModSettings): Promise<{ key: AutomodRuleKey; rule: AutomodRule; detail?: string } | null> {
    const text = m.content ?? '';
    const now = Date.now();
    const key = `${m.guildId}:${m.author.id}`;
    const shield = this.bridge.shieldModeration(m.guildId);

    // Flood counters are updated for every message, even if the rule is off.
    const times = (this.recent.get(key) ?? []).filter((t) => now - t < 60_000);
    times.push(now);
    this.recent.set(key, times);
    if (this.recent.size > 20_000) this.recent.clear();
    if (this.dupes.size > 20_000) this.dupes.clear();
    if (this.lastCase.size > 20_000) this.lastCase.clear();
    const norm = normalize(text).replace(/\s+/g, ' ').trim();
    const seen = (this.dupes.get(key) ?? []).filter((d) => now - d.at < 120_000);
    if (norm) seen.push({ text: norm, at: now });
    this.dupes.set(key, seen.slice(-10));

    for (const k of ORDER) {
      const rule: AutomodRule = s.automod[k] ?? { on: false, action: 'delete', severity: 'light', opts: {} };
      if (!rule.on && !(k === 'links' && shield?.newcomerLinksHours)) continue;
      const o = rule.opts ?? {};
      switch (k) {
        case 'invites': {
          const codes = [...text.matchAll(INVITE_RE)].map((x) => x[1]);
          if (!codes.length) break;
          if (o.allowOwn) {
            const foreign = await this.someForeign(codes, m.guildId);
            if (!foreign) break;
          }
          return { key: k, rule };
        }
        case 'words': {
          const words = ((o.words as string[]) ?? []).map((w) => normalize(w).trim()).filter(Boolean);
          if (!words.length || !norm) break;
          const found = words.find((w) =>
            o.wildcard === false ? new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(norm) : norm.includes(w),
          );
          if (found) return { key: k, rule, detail: found };
          break;
        }
        case 'mentions': {
          const n = m.mentions.users.size + m.mentions.roles.size + (m.mentions.everyone ? 5 : 0);
          if (n >= Number(o.max ?? 6)) return { key: k, rule };
          break;
        }
        case 'spam': {
          const win = Number(o.seconds ?? 5) * 1000;
          if (times.filter((t) => now - t < win).length >= Number(o.count ?? 6)) return { key: k, rule };
          break;
        }
        case 'newacc': {
          const days = Number(o.days ?? 3);
          if (now - m.author.createdTimestamp > days * 86_400_000) break;
          if (o.blockLinks !== false && !hosts(text).length && !m.attachments.size) break;
          return { key: k, rule };
        }
        case 'links': {
          const hs = hosts(text).filter((h) => !/^(discord\.gg|discord\.com|discordapp\.com)$/.test(h));
          if (!hs.length) break;
          // Stream Shield extra: newcomers may not post any link while live.
          if (shield?.newcomerLinksHours && member.joinedTimestamp && now - member.joinedTimestamp < shield.newcomerLinksHours * 3_600_000) {
            return { key: k, rule: rule.on ? rule : { ...rule, action: 'delete' }, detail: 'stream' };
          }
          if (!rule.on) break;
          const allow = (o.allow as string[]) ?? [];
          if (hs.some((h) => !hostAllowed(h, allow))) return { key: k, rule };
          break;
        }
        case 'dupes': {
          const win = Number(o.seconds ?? 30) * 1000;
          if (norm.length >= 2 && seen.filter((d) => d.text === norm && now - d.at < win).length >= Number(o.count ?? 3)) return { key: k, rule };
          break;
        }
        case 'zalgo': {
          const marks = (text.match(COMBINING_RE) ?? []).length;
          if (marks >= 12 && marks / Math.max(1, text.length) > 0.3) return { key: k, rule };
          break;
        }
        case 'caps': {
          const letters = text.replace(CUSTOM_EMOJI_RE, '').replace(/[^\p{L}]/gu, '');
          if (letters.length < Number(o.minLength ?? 12)) break;
          const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
          if ((upper / letters.length) * 100 >= Number(o.percent ?? 70)) return { key: k, rule };
          break;
        }
        case 'emoji': {
          const n = (text.match(CUSTOM_EMOJI_RE) ?? []).length + (text.replace(CUSTOM_EMOJI_RE, '').match(UNICODE_EMOJI_RE) ?? []).length;
          if (n > Number(o.max ?? 12)) return { key: k, rule };
          break;
        }
      }
    }
    return null;
  }

  private async someForeign(codes: string[], guildId: string): Promise<boolean> {
    for (const code of codes.slice(0, 3)) {
      let gid = this.inviteGuild.get(code);
      if (gid === undefined) {
        const inv = await this.client.fetchInvite(code).catch(() => null);
        gid = inv?.guild?.id ?? null;
        this.inviteGuild.set(code, gid);
        if (this.inviteGuild.size > 500) this.inviteGuild.clear();
      }
      if (gid !== guildId) return true;
    }
    return false;
  }

  private async act(m: Message<true>, member: GuildMember, s: ModSettings, rule: AutomodRule, key: AutomodRuleKey, detail?: string) {
    await m.delete().catch(() => null);
    await this.mod.recordHit(m.guildId, key, m.author.id);

    const ckey = `${m.guildId}:${m.author.id}`;
    const recentCase = Date.now() - (this.lastCase.get(ckey) ?? 0) < 15_000;
    if (rule.action === 'delete' || recentCase) return;
    this.lastCase.set(ckey, Date.now());

    const shield = this.bridge.shieldModeration(m.guildId);
    const base = this.mod.weight(s, rule.severity);
    const points = shield?.doubleWeight ? base * 2 : base;
    const reason = `AutoMod: ${RULE_REASON[key]}${detail === 'stream' ? ' (Stream Shield)' : ''}${shield?.doubleWeight ? ' · stream x2' : ''}`;
    const action = rule.action === 'kick' ? 'kick' : rule.action.startsWith('timeout') ? 'timeout' : 'warn';
    const minutes = rule.action === 'timeout_10m' ? 10 : rule.action === 'timeout_1h' ? 60 : null;
    await this.mod.perform(m.guild, action, m.author, { id: null, tag: 'AutoMod' }, {
      reason,
      minutes,
      points,
      evidence: m.content?.slice(0, 1000) || null,
      source: `automod:${key}`,
    });
    if ('send' in m.channel) {
      const note = await m.channel
        .send({ content: `⚠️ <@${m.author.id}>, your message was removed: ${RULE_REASON[key].toLowerCase()}.`, allowedMentions: { users: [m.author.id] } })
        .catch(() => null);
      if (note) setTimeout(() => note.delete().catch(() => null), 6000);
    }
    void member;
  }
}
