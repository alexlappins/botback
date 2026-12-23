import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomBytes } from 'crypto';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  type Guild,
  type GuildMember,
  PermissionFlagsBits,
  type TextChannel,
} from 'discord.js';
import { In, LessThanOrEqual, MoreThan, Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { SecurityBridge } from '../common/security-bridge.service';
import { Goal } from '../goals/entities/goal.entity';
import { FREE_LIMITS } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { ModCase } from '../moderation/entities/moderation.entities';
import { ViewerLink } from '../twitch/entities/twitch-features.entities';
import { renderWinnerCard } from './giveaway-card';
import {
  DEFAULT_REQ,
  Giveaway,
  type GiveawayDraft,
  GiveawayEntry,
  GiveawaySettings,
  GiveawayTemplate,
  type GiveawayWinner,
  type StartMode,
} from './entities/giveaway.entities';

export const GW = 'gw';
const WATCH_TICK_MIN = 5;
const MAX_STREAM_GIVEAWAY_MIN = 12 * 60;
const DEFAULT_DM = '🎉 You won **{prize}** on **{server}**!{claim}';

export type Check = { ok: true; tickets: number; parts: string[] } | { ok: false; reasons: string[] };
export type Res<T = Giveaway> = { ok: true; giveaway: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const hex = (c: string, d: number) => {
  const n = parseInt(String(c ?? '').replace('#', ''), 16);
  return Number.isFinite(n) ? n : d;
};

/** Deterministic weighted draw without replacement from a seed (Verify can reproduce it). */
export function drawWinners(entries: { userId: string; tickets: number }[], count: number, seed: string, exclude: Set<string> = new Set()): string[] {
  const pool = entries.filter((e) => !exclude.has(e.userId) && e.tickets > 0).sort((a, b) => a.userId.localeCompare(b.userId));
  const out: string[] = [];
  let n = 0;
  while (out.length < count && pool.length) {
    const total = pool.reduce((s, e) => s + e.tickets, 0);
    const h = createHmac('sha256', seed).update(String(n++)).digest();
    const r = Number(h.readBigUInt64BE(0) % BigInt(total));
    let acc = 0;
    const idx = pool.findIndex((e) => (acc += e.tickets) > r);
    out.push(pool[idx].userId);
    pool.splice(idx, 1);
  }
  return out;
}

export function listHash(entries: { userId: string; tickets: number }[]): string {
  const s = [...entries]
    .sort((a, b) => a.userId.localeCompare(b.userId))
    .map((e) => `${e.userId}:${e.tickets}`)
    .join(',');
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function fmtDuration(min: number): string {
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}

/** Weekday (0=Sun) and minutes since midnight in a time zone. */
function localParts(tz: string, at: Date): { wd: number; min: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
    const h = Number(parts.find((p) => p.type === 'hour')?.value);
    const m = Number(parts.find((p) => p.type === 'minute')?.value);
    return wd >= 0 && Number.isFinite(h) ? { wd, min: h * 60 + m } : null;
  } catch {
    return null;
  }
}

/** True if a weekly slot (weekday + HH:MM in tz) happened in the last `windowMin` minutes and after lastRunAt. */
export function weeklyDue(t: Pick<GiveawayTemplate, 'weekday' | 'time' | 'tz' | 'lastRunAt'>, now = new Date(), windowMin = 30): boolean {
  const p = localParts(t.tz, now);
  if (!p) return false;
  const [hh, mm] = t.time.split(':').map(Number);
  const slot = (hh || 0) * 60 + (mm || 0);
  if (p.wd !== t.weekday) return false;
  const since = p.min - slot;
  if (since < 0 || since >= windowMin) return false;
  return !t.lastRunAt || now.getTime() - t.lastRunAt.getTime() > windowMin * 60_000 + 60_000;
}

@Injectable()
export class GiveawaysService implements OnModuleInit {
  private readonly logger = new Logger(GiveawaysService.name);
  private cache = new Map<string, { at: number; row: GiveawaySettings }>();
  private countTimers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly bridge: SecurityBridge,
    private readonly leveling: LevelingService,
    @InjectRepository(GiveawaySettings) private readonly settingsRepo: Repository<GiveawaySettings>,
    @InjectRepository(Giveaway) readonly gwRepo: Repository<Giveaway>,
    @InjectRepository(GiveawayEntry) readonly entryRepo: Repository<GiveawayEntry>,
    @InjectRepository(GiveawayTemplate) readonly tplRepo: Repository<GiveawayTemplate>,
    @InjectRepository(UserXp) private readonly xpRepo: Repository<UserXp>,
    @InjectRepository(XpEventLog) private readonly xpLogRepo: Repository<XpEventLog>,
    @InjectRepository(ModCase) private readonly caseRepo: Repository<ModCase>,
    @InjectRepository(ViewerLink) private readonly linkRepo: Repository<ViewerLink>,
    @InjectRepository(Goal) private readonly goalRepo: Repository<Goal>,
    private readonly premium: PremiumService,
  ) {}

  /** Parts of a draft that need Premium (Free/Premium split 22.12.2026). */
  static premiumParts(d: Pick<GiveawayDraft, 'req' | 'bonus' | 'levelBonus' | 'claim' | 'codes' | 'endWithStream'>): string[] {
    const out: string[] = [];
    if ((d.req?.watchMin ?? 0) > 0) out.push('watch-time condition');
    if (d.bonus?.length || d.levelBonus) out.push('bonus entries');
    if (d.codes?.length) out.push('codes in DMs');
    if (d.claim) out.push('"claim the prize" button');
    if (d.endWithStream) out.push('ending with the stream');
    return out;
  }

  onModuleInit() {
    this.bridge.streamListeners.push({
      online: (g, sub) => this.onStreamOnline(g, sub),
      offline: (g, sub) => this.onStreamOffline(g, sub),
    });
  }

  // ── settings ─────────────────────────────────────────────

  async getSettings(guildId: string): Promise<GiveawaySettings> {
    const hit = this.cache.get(guildId);
    if (hit && Date.now() - hit.at < 30_000) return hit.row;
    const row =
      (await this.settingsRepo.findOne({ where: { guildId } })) ??
      this.settingsRepo.create({ guildId, enabled: false, logChannelId: null, managerRoleIds: [], blacklistRoleId: null, dmEnabled: true, dmTemplate: null, winnerCard: true, defaultColor: '#ffda78' });
    this.cache.set(guildId, { at: Date.now(), row });
    return row;
  }

  async updateSettings(guildId: string, patch: Partial<GiveawaySettings>) {
    const row = await this.getSettings(guildId);
    const saved = await this.settingsRepo.save(this.settingsRepo.merge(this.settingsRepo.create({ ...row }), patch, { guildId }));
    this.cache.delete(guildId);
    return saved;
  }

  async isManager(m: GuildMember): Promise<boolean> {
    if (m.id === m.guild.ownerId || m.permissions.has(PermissionFlagsBits.Administrator) || m.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    const s = await this.getSettings(m.guild.id);
    return s.managerRoleIds.some((r) => m.roles.cache.has(r));
  }

  // ── create / start ───────────────────────────────────────

  private async nextNumber(guildId: string): Promise<number> {
    const r = await this.gwRepo.createQueryBuilder('g').select('COALESCE(MAX(g.number), 0)', 'max').where('g.guild_id = :guildId', { guildId }).getRawOne<{ max: number | string }>();
    return Number(r?.max ?? 0) + 1;
  }

  /** Create from a draft. mode 'now' starts right away, 'schedule' waits for startsAt. */
  async create(
    guild: Guild,
    draft: GiveawayDraft,
    host: { id: string | null; tag: string },
    mode: StartMode,
    opts: { startsAt?: Date | null; templateId?: string | null; streamSubId?: string | null } = {},
  ): Promise<Res> {
    const s = await this.getSettings(guild.id);
    if (!s.enabled) return fail('Giveaways are turned off on this server.');
    if (!draft.prize.trim()) return fail('The giveaway needs a prize.');
    if (!(await this.premium.isPremium(guild.id))) {
      const parts = GiveawaysService.premiumParts(draft);
      if (parts.length) return fail(`These options are part of Level UP Premium: ${parts.join(', ')}. Turn them off or get Premium.`);
      const running = await this.gwRepo.count({ where: { guildId: guild.id, status: In(['live', 'scheduled']) } });
      if (running >= FREE_LIMITS.giveawaysActive) {
        return fail(`The free plan runs ${FREE_LIMITS.giveawaysActive} giveaways at a time. End one first, or get Premium for more.`);
      }
    }
    const ch = draft.channelId ? guild.channels.cache.get(draft.channelId) : null;
    if (!ch?.isTextBased()) return fail('Pick a text channel for the giveaway.');
    if (mode === 'schedule' && (!opts.startsAt || opts.startsAt.getTime() < Date.now() - 60_000)) return fail('Pick a start time in the future.');
    let g: Giveaway | null = null;
    for (let i = 0; i < 5 && !g; i += 1) {
      try {
        g = await this.gwRepo.save(
          this.gwRepo.create({
            ...draft,
            req: { ...DEFAULT_REQ, ...draft.req },
            guildId: guild.id,
            number: await this.nextNumber(guild.id),
            hostId: host.id,
            hostTag: host.tag,
            status: 'scheduled',
            startMode: mode,
            startsAt: mode === 'schedule' ? opts.startsAt! : new Date(),
            templateId: opts.templateId ?? null,
            streamSubId: opts.streamSubId ?? null,
            winners: [],
          }),
        );
      } catch (e) {
        if (!String((e as Error).message).includes('duplicate')) throw e;
      }
    }
    if (!g) return fail('Could not create the giveaway, try again.');
    if (mode === 'schedule') {
      await this.log(guild, s, `🗓 **Giveaway #${g.number}** scheduled: ${g.prize} · starts <t:${Math.floor(g.startsAt!.getTime() / 1000)}:f>`);
      return { ok: true, giveaway: g };
    }
    return this.start(guild, g);
  }

  async start(guild: Guild, g: Giveaway): Promise<Res> {
    const s = await this.getSettings(guild.id);
    const ch = g.channelId ? guild.channels.cache.get(g.channelId) : null;
    if (!ch?.isTextBased()) {
      await this.gwRepo.update({ id: g.id }, { status: 'cancelled' });
      return fail('The giveaway channel is missing.');
    }
    const now = new Date();
    const minutes = g.endWithStream ? Math.min(MAX_STREAM_GIVEAWAY_MIN, Math.max(g.durationMin, MAX_STREAM_GIVEAWAY_MIN)) : g.durationMin;
    g.status = 'live';
    g.startsAt = now;
    g.endsAt = new Date(now.getTime() + minutes * 60_000);
    const msg = await (ch as TextChannel)
      .send({
        content: g.pingRoleId ? `<@&${g.pingRoleId}>` : undefined,
        embeds: [this.embed(g, 0)],
        components: this.buttons(g, 0),
        allowedMentions: { roles: g.pingRoleId ? [g.pingRoleId] : [] },
      })
      .catch((e) => {
        this.logger.warn(`giveaway post failed: ${(e as Error).message}`);
        return null;
      });
    if (!msg) {
      await this.gwRepo.update({ id: g.id }, { status: 'cancelled' });
      return fail('Level UP cannot post in that channel — check its permissions.');
    }
    g.messageId = msg.id;
    await this.gwRepo.update({ id: g.id }, { status: 'live', startsAt: g.startsAt, endsAt: g.endsAt, messageId: msg.id });
    await this.log(guild, s, `🎉 **Giveaway #${g.number}** started: ${g.prize} · <#${g.channelId}> · ends <t:${Math.floor(g.endsAt.getTime() / 1000)}:R>`);
    return { ok: true, giveaway: g };
  }

  reqLines(g: Pick<Giveaway, 'req'>): string[] {
    const r = g.req;
    return [
      r.roleId && `role <@&${r.roleId}>`,
      r.level > 0 && `level ${r.level}+`,
      r.msgs7 > 0 && `${r.msgs7} messages in 7 days`,
      r.watchMin > 0 && `${r.watchMin} min of streams watched (30 days)`,
      r.accountDays > 0 && `account ${r.accountDays}+ days old`,
      r.joinedBefore && 'on the server before the start',
      r.clean && 'no punishments in 30 days',
      r.linked && 'linked Twitch account',
    ].filter(Boolean) as string[];
  }

  embed(g: Giveaway, entrants: number): EmbedBuilder {
    const ended = g.status === 'ended' || g.status === 'cancelled';
    const e = new EmbedBuilder()
      .setColor(ended ? 0x8b86b8 : hex(g.color, 0xffda78))
      .setTitle(`🎉 ${g.prize}`.slice(0, 256))
      .setFooter({ text: `Giveaway #${g.number}${g.hostTag ? ` · hosted by ${g.hostTag}` : ''}` });
    if (g.description) e.setDescription(g.description.slice(0, 2000));
    if (g.status === 'cancelled') e.addFields({ name: 'Status', value: 'Cancelled' });
    else if (ended) {
      const ws = g.winners.filter((w) => !w.replaced);
      e.addFields({ name: ws.length > 1 ? 'Winners' : 'Winner', value: ws.length ? ws.map((w) => `<@${w.userId}>`).join(', ') : 'Nobody entered 😢' });
      e.addFields({ name: 'Entrants', value: String(entrants), inline: true });
    } else {
      const end = g.endsAt ? Math.floor(g.endsAt.getTime() / 1000) : null;
      e.addFields(
        { name: 'Ends', value: g.endWithStream ? `when the stream ends${end ? ` (at the latest <t:${end}:f>)` : ''}` : end ? `<t:${end}:R> · <t:${end}:f>` : '—', inline: true },
        { name: 'Winners', value: String(g.winnerCount), inline: true },
      );
      const req = this.reqLines(g);
      if (req.length) e.addFields({ name: 'Requirements', value: req.join(' · ').slice(0, 1024) });
      const bonus = [...g.bonus.map((b) => `<@&${b.roleId}> +${b.entries}`), ...(g.levelBonus ? ['+1 per 10 levels'] : [])];
      if (bonus.length) e.addFields({ name: 'Bonus entries', value: bonus.join(' · ').slice(0, 1024) });
    }
    if (g.imageUrl && /^https?:\/\//.test(g.imageUrl)) e.setImage(g.imageUrl);
    return e;
  }

  buttons(g: Giveaway, entrants: number) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (g.status === 'live') {
      row.addComponents(
        new ButtonBuilder().setCustomId(`${GW}/enter/${g.id}`).setLabel('Enter').setEmoji('🎉').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${GW}/me/${g.id}`).setLabel(String(entrants)).setEmoji('👥').setStyle(ButtonStyle.Secondary),
      );
    } else if (g.status === 'ended') {
      row.addComponents(new ButtonBuilder().setCustomId(`${GW}/verify/${g.id}`).setLabel('Verify').setEmoji('🔍').setStyle(ButtonStyle.Secondary));
    } else return [];
    return [row];
  }

  // ── entering ─────────────────────────────────────────────

  async check(member: GuildMember, g: Giveaway): Promise<Check> {
    const s = await this.getSettings(member.guild.id);
    const premium = await this.premium.isPremium(member.guild.id);
    // A giveaway made on Premium keeps running after Premium ends, without its Premium parts.
    const r = { ...DEFAULT_REQ, ...g.req, ...(premium ? {} : { watchMin: 0 }) };
    const reasons: string[] = [];
    if (s.blacklistRoleId && member.roles.cache.has(s.blacklistRoleId)) return { ok: false, reasons: ["You can't take part in giveaways on this server."] };
    if (r.roleId && !member.roles.cache.has(r.roleId)) reasons.push(`You need the <@&${r.roleId}> role.`);
    const xp = r.level > 0 || g.levelBonus ? await this.xpRepo.findOne({ where: { serverId: member.guild.id, discordId: member.id } }) : null;
    const level = xp?.level ?? 0;
    if (r.level > 0 && level < r.level) reasons.push(`You need level **${r.level}** (you're level ${level}).`);
    if (r.msgs7 > 0) {
      const n = await this.xpLogRepo.count({ where: { serverId: member.guild.id, discordId: member.id, eventType: 'chat', createdAt: MoreThan(new Date(Date.now() - 7 * 86_400_000)) } });
      if (n < r.msgs7) reasons.push(`You need **${r.msgs7 - n} more** active messages this week (${n} of ${r.msgs7}).`);
    }
    if (r.watchMin > 0) {
      const ticks = await this.xpLogRepo.count({ where: { serverId: member.guild.id, discordId: member.id, eventType: 'watch', createdAt: MoreThan(new Date(Date.now() - 30 * 86_400_000)) } });
      const watched = ticks * WATCH_TICK_MIN;
      if (watched < r.watchMin) reasons.push(`You need **${r.watchMin - watched} more minutes** of watched streams in the last 30 days (${watched} of ${r.watchMin}). Catch the next stream!`);
    }
    if (r.accountDays > 0) {
      const days = Math.floor((Date.now() - member.user.createdTimestamp) / 86_400_000);
      if (days < r.accountDays) reasons.push(`Your Discord account must be at least ${r.accountDays} days old.`);
    }
    if (r.joinedBefore && g.startsAt && member.joinedTimestamp && member.joinedTimestamp > g.startsAt.getTime()) reasons.push('You joined the server after this giveaway started.');
    if (r.clean) {
      const n = await this.caseRepo.count({
        where: { guildId: member.guild.id, userId: member.id, action: In(['warn', 'timeout', 'kick', 'ban', 'softban']), resolved: false, createdAt: MoreThan(new Date(Date.now() - 30 * 86_400_000)) },
      });
      if (n > 0) reasons.push('You had a moderation punishment in the last 30 days.');
    }
    if (r.linked && !(await this.linkRepo.findOne({ where: { discordUserId: member.id } }))) reasons.push('Link your Twitch account first.');
    if (reasons.length) return { ok: false, reasons };
    let tickets = 1;
    const parts = ['base 1'];
    for (const b of premium ? g.bonus : []) {
      if (member.roles.cache.has(b.roleId) && b.entries > 0) {
        tickets += b.entries;
        parts.push(`+${b.entries} (<@&${b.roleId}>)`);
      }
    }
    if (premium && g.levelBonus && level >= 10) {
      const add = Math.floor(level / 10);
      tickets += add;
      parts.push(`+${add} (level ${level})`);
    }
    return { ok: true, tickets: Math.min(tickets, 100), parts };
  }

  async enter(member: GuildMember, g: Giveaway): Promise<{ ok: boolean; text: string; entered?: boolean }> {
    if (g.status !== 'live' || (g.endsAt && g.endsAt.getTime() < Date.now())) return { ok: false, text: 'This giveaway is over.' };
    const existing = await this.entryRepo.findOne({ where: { giveawayId: g.id, userId: member.id } });
    if (existing) return { ok: true, entered: true, text: `You're already in with **${existing.tickets}** ${existing.tickets === 1 ? 'entry' : 'entries'}. Good luck!` };
    const c = await this.check(member, g);
    if (!c.ok) return { ok: false, text: `⛔ Not yet:\n${c.reasons.map((r) => `• ${r}`).join('\n')}` };
    await this.entryRepo.insert({ giveawayId: g.id, userId: member.id, userTag: member.user.tag ?? member.user.username, tickets: c.tickets }).catch(() => null);
    this.scheduleCount(g);
    return { ok: true, entered: true, text: `✅ You're in! You have **${c.tickets}** ${c.tickets === 1 ? 'entry' : 'entries'}: ${c.parts.join(' ')}. Good luck!` };
  }

  async leave(userId: string, g: Giveaway): Promise<boolean> {
    if (g.status !== 'live') return false;
    const r = await this.entryRepo.delete({ giveawayId: g.id, userId });
    if (r.affected) this.scheduleCount(g);
    return !!r.affected;
  }

  /** Updates the 👥 counter at most every 5 seconds per giveaway. */
  private scheduleCount(g: Giveaway) {
    if (this.countTimers.has(g.id)) return;
    this.countTimers.set(
      g.id,
      setTimeout(() => {
        this.countTimers.delete(g.id);
        void this.refreshMessage(g.id).catch(() => null);
      }, 5000),
    );
  }

  async refreshMessage(id: string) {
    const g = await this.gwRepo.findOne({ where: { id } });
    if (!g?.channelId || !g.messageId) return;
    const guild = this.client.guilds.cache.get(g.guildId);
    const ch = guild?.channels.cache.get(g.channelId);
    if (!ch?.isTextBased()) return;
    const msg = await ch.messages.fetch(g.messageId).catch(() => null);
    const n = await this.entryRepo.count({ where: { giveawayId: g.id } });
    await msg?.edit({ embeds: [this.embed(g, n)], components: this.buttons(g, n) }).catch(() => null);
  }

  // ── ending & winners ─────────────────────────────────────

  async end(guild: Guild, g: Giveaway): Promise<Res> {
    if (g.status !== 'live') return fail('This giveaway is not running.');
    if (this.busy.has(g.id)) return fail('Already ending…');
    this.busy.add(g.id);
    try {
      const done = await this.gwRepo
        .createQueryBuilder()
        .update(Giveaway)
        .set({ status: 'ended', endedAt: new Date() })
        .where(`id = :id AND status = 'live'`, { id: g.id })
        .execute();
      if (!done.affected) return fail('Already ended.');
      g.status = 'ended';
      g.endedAt = new Date();
      const entries = await this.entryRepo.find({ where: { giveawayId: g.id } });
      const seed = randomBytes(16).toString('hex');
      const picked = await this.pickPresent(guild, entries, g.winnerCount, seed, new Set());
      g.winners = picked.map((p) => this.winner(g, p));
      g.drawProof = { seed, entrants: entries.length, tickets: entries.reduce((s, e) => s + e.tickets, 0), listHash: listHash(entries), at: new Date().toISOString() };
      await this.gwRepo.update({ id: g.id }, { winners: g.winners, drawProof: g.drawProof });
      await this.announce(guild, g, entries.length, g.winners);
      return { ok: true, giveaway: g };
    } finally {
      this.busy.delete(g.id);
    }
  }

  /** Draw, skipping people who left the server (they are excluded and the draw continues). */
  private async pickPresent(guild: Guild, entries: GiveawayEntry[], count: number, seed: string, exclude: Set<string>) {
    const out: { member: GuildMember }[] = [];
    const skip = new Set(exclude);
    for (let round = 0; round < 10 && out.length < count; round += 1) {
      const ids = drawWinners(entries, count - out.length, `${seed}:${round}`, skip);
      if (!ids.length) break;
      for (const id of ids) {
        skip.add(id);
        const m = await guild.members.fetch(id).catch(() => null);
        if (m) out.push({ member: m });
      }
    }
    return out;
  }

  private winner(g: Giveaway, p: { member: GuildMember }): GiveawayWinner {
    return {
      userId: p.member.id,
      tag: p.member.user.tag ?? p.member.user.username,
      avatar: p.member.displayAvatarURL({ extension: 'png', size: 128 }),
      claimed: !g.claim,
      deadline: g.claim ? new Date(Date.now() + g.claimHours * 3_600_000).toISOString() : null,
      code: null,
      replaced: false,
    };
  }

  private async announce(guild: Guild, g: Giveaway, entrants: number, fresh: GiveawayWinner[], reroll = false) {
    const s = await this.getSettings(guild.id);
    await this.refreshMessage(g.id);
    const ch = g.channelId ? guild.channels.cache.get(g.channelId) : null;
    if (ch?.isTextBased()) {
      const files: AttachmentBuilder[] = [];
      if (s.winnerCard && fresh.length) {
        try {
          const style = ((await this.leveling.peekSettings(guild.id).catch(() => null)) ?? DEFAULT_CARD_STYLE) as RankCardStyle;
          const png = await renderWinnerCard({ prize: g.prize, winners: fresh.map((w) => ({ name: w.tag, avatar: w.avatar })), entrants, host: g.hostTag }, style);
          files.push(new AttachmentBuilder(png, { name: 'giveaway-winners.png' }));
        } catch (e) {
          this.logger.warn(`winner card failed: ${(e as Error).message}`);
        }
      }
      const mention = fresh.map((w) => `<@${w.userId}>`).join(' ');
      await ch
        .send({
          content: fresh.length
            ? `🎉 ${reroll ? 'New winner' : 'Congratulations'} ${mention}! You won **${g.prize}**.${g.claim ? ` Check your DMs and claim it within ${g.claimHours} h.` : ''}`
            : `😢 Nobody could win **${g.prize}** — there were no valid entries.`,
          files,
          components: this.buttons(g, entrants),
          allowedMentions: { users: fresh.map((w) => w.userId) },
          reply: g.messageId ? { messageReference: g.messageId, failIfNotExists: false } : undefined,
        })
        .catch(() => null);
    }
    for (const w of fresh) await this.dmWinner(guild, g, w, s);
    await this.log(guild, s, `🏆 **Giveaway #${g.number}** ${reroll ? 'reroll' : 'ended'}: ${g.prize} · ${fresh.length ? fresh.map((w) => `<@${w.userId}>`).join(', ') : 'no winners'} · ${entrants} entrants`);
  }

  private async dmWinner(guild: Guild, g: Giveaway, w: GiveawayWinner, s: GiveawaySettings) {
    if (!s.dmEnabled && !g.claim) return;
    const user = await this.client.users.fetch(w.userId).catch(() => null);
    const text = (s.dmTemplate || DEFAULT_DM)
      .replaceAll('{prize}', g.prize)
      .replaceAll('{server}', guild.name)
      .replaceAll('{host}', g.hostTag || 'the team')
      .replaceAll('{claim}', g.claim ? `\nPress the button within ${g.claimHours} h to claim it.` : '')
      .slice(0, 1900);
    const rows = g.claim
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${GW}/claim/${g.id}`).setLabel('Claim prize').setEmoji('🎁').setStyle(ButtonStyle.Success))]
      : [];
    let code = '';
    if (!g.claim && g.codes.length) {
      const c = await this.takeCode(g, w.userId);
      if (c) code = `\n🎁 Your code: \`${c}\``;
    }
    await user?.send({ content: text + code, components: rows }).catch(() => null);
  }

  /** Gives the next unused code to this winner (atomic per giveaway). */
  private async takeCode(g: Giveaway, userId: string): Promise<string | null> {
    const fresh = await this.gwRepo.findOne({ where: { id: g.id } });
    if (!fresh) return null;
    const w = fresh.winners.find((x) => x.userId === userId && !x.replaced);
    if (!w) return null;
    if (w.code) return w.code;
    const used = new Set(fresh.winners.map((x) => x.code).filter(Boolean));
    const code = fresh.codes.find((c) => !used.has(c)) ?? null;
    if (!code) return null;
    w.code = code;
    await this.gwRepo.update({ id: g.id }, { winners: fresh.winners });
    g.winners = fresh.winners;
    return code;
  }

  async claim(userId: string, id: string): Promise<{ ok: boolean; text: string }> {
    const g = await this.gwRepo.findOne({ where: { id } });
    if (!g) return { ok: false, text: 'Giveaway not found.' };
    const w = g.winners.find((x) => x.userId === userId && !x.replaced);
    if (!w) return { ok: false, text: 'This prize is not yours (or the claim time ran out).' };
    if (w.deadline && Date.parse(w.deadline) < Date.now() && !w.claimed) return { ok: false, text: 'The claim time ran out.' };
    if (!w.claimed) {
      w.claimed = true;
      await this.gwRepo.update({ id: g.id }, { winners: g.winners });
      const guild = this.client.guilds.cache.get(g.guildId);
      if (guild) await this.log(guild, await this.getSettings(g.guildId), `🎁 <@${userId}> claimed **${g.prize}** (giveaway #${g.number})`);
    }
    const code = g.codes.length ? await this.takeCode(g, userId) : null;
    return {
      ok: true,
      text: code ? `🎁 Claimed! Your code: \`${code}\`` : g.codes.length ? '🎁 Claimed! The team will contact you — codes ran out.' : '🎁 Claimed! The team will contact you about the prize.',
    };
  }

  /** Replace one winner (or all not-yet-claimed ones when userId is null). */
  async reroll(guild: Guild, g: Giveaway, userId: string | null): Promise<Res> {
    if (g.status !== 'ended') return fail('You can reroll only an ended giveaway.');
    const targets = g.winners.filter((w) => !w.replaced && (userId ? w.userId === userId : !w.claimed || !g.claim));
    const places = userId ? targets.length : Math.max(1, targets.length);
    if (userId && !targets.length) return fail('That member is not a current winner.');
    if (!userId && !targets.length && g.winners.some((w) => !w.replaced)) return fail('Every winner has already claimed the prize. Pick one winner to reroll.');
    const entries = await this.entryRepo.find({ where: { giveawayId: g.id } });
    const exclude = new Set(g.winners.map((w) => w.userId));
    const picked = await this.pickPresent(guild, entries, places, randomBytes(16).toString('hex'), exclude);
    // Nobody left to pick: keep the current winners as they are.
    if (!picked.length) return fail('Nobody else can win — every other entrant was already picked or left the server.');
    for (const w of targets.slice(0, picked.length)) w.replaced = true;
    const fresh = picked.map((p) => this.winner(g, p));
    g.winners = [...g.winners, ...fresh];
    await this.gwRepo.update({ id: g.id }, { winners: g.winners });
    await this.announce(guild, g, entries.length, fresh, true);
    return { ok: true, giveaway: g };
  }

  async cancel(guild: Guild, g: Giveaway): Promise<Res> {
    if (g.status === 'ended' || g.status === 'cancelled') return fail('This giveaway is already over.');
    g.status = 'cancelled';
    await this.gwRepo.update({ id: g.id }, { status: 'cancelled', endedAt: new Date() });
    await this.refreshMessage(g.id);
    await this.log(guild, await this.getSettings(guild.id), `🛑 **Giveaway #${g.number}** cancelled: ${g.prize}`);
    return { ok: true, giveaway: g };
  }

  async verifyText(g: Giveaway, userId: string): Promise<string> {
    const p = g.drawProof;
    const mine = await this.entryRepo.findOne({ where: { giveawayId: g.id, userId } });
    const total = p?.tickets ?? 0;
    const lines = [
      `**Giveaway #${g.number}** · ${g.prize}`,
      `Entrants: **${p?.entrants ?? 0}** · entries in the draw: **${total}**`,
      `Winners were drawn at random, weighted by entries, at <t:${Math.floor(Date.parse(p?.at ?? new Date().toISOString()) / 1000)}:f>.`,
      p ? `Entry list fingerprint: \`${p.listHash}\` · seed \`${p.seed.slice(0, 12)}…\`` : '',
      mine ? `You were in with **${mine.tickets}** ${mine.tickets === 1 ? 'entry' : 'entries'} (${total ? ((mine.tickets / total) * 100).toFixed(1) : 0}% chance per place).` : 'You did not enter this giveaway.',
    ];
    return lines.filter(Boolean).join('\n');
  }

  // ── timers & triggers ────────────────────────────────────

  @Interval(30_000)
  async sweep(): Promise<void> {
    const now = new Date();
    const due = await this.gwRepo.find({ where: { status: 'scheduled', startsAt: LessThanOrEqual(now) }, take: 20 }).catch(() => [] as Giveaway[]);
    for (const g of due) {
      const guild = this.client.guilds.cache.get(g.guildId);
      if (guild && (await this.getSettings(g.guildId)).enabled) await this.start(guild, g).catch(() => null);
    }
    const ending = await this.gwRepo.find({ where: { status: 'live', endsAt: LessThanOrEqual(now) }, take: 20 }).catch(() => [] as Giveaway[]);
    for (const g of ending) {
      const guild = this.client.guilds.cache.get(g.guildId);
      if (guild) await this.end(guild, g).catch((e) => this.logger.warn(`end failed: ${(e as Error).message}`));
    }
    // Unclaimed prizes → automatic reroll of that place.
    const claimable = await this.gwRepo
      .createQueryBuilder('g')
      .where(`g.status = 'ended' AND g.claim = true AND g.ended_at > :since`, { since: new Date(now.getTime() - 30 * 86_400_000) })
      .take(50)
      .getMany()
      .catch(() => [] as Giveaway[]);
    for (const g of claimable) {
      const late = g.winners.filter((w) => !w.replaced && !w.claimed && w.deadline && Date.parse(w.deadline) < now.getTime());
      if (!late.length) continue;
      const guild = this.client.guilds.cache.get(g.guildId);
      if (!guild) continue;
      for (const w of late) {
        const r = await this.reroll(guild, g, w.userId).catch(() => null);
        if (r?.ok) continue;
        // Nobody left to take the place: close it so the sweep stops retrying.
        const fresh = await this.gwRepo.findOne({ where: { id: g.id } });
        const x = fresh?.winners.find((y) => y.userId === w.userId && !y.replaced && !y.claimed);
        if (!fresh || !x) continue;
        x.replaced = true;
        await this.gwRepo.update({ id: g.id }, { winners: fresh.winners });
        g.winners = fresh.winners;
        await this.log(guild, await this.getSettings(guild.id), `⌛ **Giveaway #${g.number}**: <@${w.userId}> did not claim **${g.prize}** in time and nobody else was left to draw.`);
      }
    }
  }

  @Interval(60_000)
  async templateSweep(): Promise<void> {
    const tpls = await this.tplRepo.find({ where: { active: true, trigger: In(['weekly', 'goal']) } }).catch(() => [] as GiveawayTemplate[]);
    for (const t of tpls) {
      const guild = this.client.guilds.cache.get(t.guildId);
      if (!guild || !(await this.getSettings(t.guildId)).enabled) continue;
      if (!(await this.premium.isPremium(t.guildId))) continue; // automatic giveaways are Premium; templates stay saved
      if (t.trigger === 'weekly' && weeklyDue(t)) {
        await this.tplRepo.update({ id: t.id }, { lastRunAt: new Date() });
        await this.create(guild, t.draft, { id: null, tag: 'Level UP' }, 'now', { templateId: t.id }).catch(() => null);
      }
      if (t.trigger === 'goal' && t.goalName) {
        const reached = await this.goalRepo.findOne({
          where: { guildId: t.guildId, name: t.goalName, status: 'reached', reachedAt: MoreThan(t.lastRunAt ?? t.updatedAt) },
          order: { reachedAt: 'DESC' },
        });
        if (reached) {
          await this.tplRepo.update({ id: t.id }, { lastRunAt: reached.reachedAt ?? new Date() });
          await this.create(guild, t.draft, { id: null, tag: 'Level UP' }, 'now', { templateId: t.id }).catch(() => null);
        }
      }
    }
  }

  async onStreamOnline(guildId: string, subId: string) {
    const s = await this.getSettings(guildId);
    if (!s.enabled) return;
    if (!(await this.premium.isPremium(guildId))) return; // "a giveaway on every stream" is Premium
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return;
    const tpls = await this.tplRepo.find({ where: { guildId, active: true, trigger: 'stream' } });
    for (const t of tpls) {
      const running = await this.gwRepo.count({ where: { guildId, templateId: t.id, status: 'live' } });
      if (running) continue;
      await this.tplRepo.update({ id: t.id }, { lastRunAt: new Date() });
      await this.create(guild, t.draft, { id: null, tag: 'Level UP' }, 'now', { templateId: t.id, streamSubId: subId });
    }
  }

  async onStreamOffline(guildId: string, subId: string) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return;
    const live = await this.gwRepo.find({ where: { guildId, status: 'live', endWithStream: true, streamSubId: subId } });
    for (const g of live) await this.end(guild, g);
  }

  async log(guild: Guild, s: GiveawaySettings, text: string) {
    if (!s.logChannelId) return;
    const ch = guild.channels.cache.get(s.logChannelId);
    if (ch?.isTextBased()) await ch.send({ embeds: [new EmbedBuilder().setColor(0xffda78).setDescription(text).setTimestamp(new Date())], allowedMentions: { parse: [] } }).catch(() => null);
  }
}
