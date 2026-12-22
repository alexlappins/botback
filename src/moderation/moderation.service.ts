import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  type Guild,
  type GuildMember,
  PermissionFlagsBits,
  type User,
} from 'discord.js';
import { LessThanOrEqual, MoreThanOrEqual, Repository } from 'typeorm';

import { AUTOMOD_DEFAULTS, DEFAULT_LADDER, DEFAULT_REASONS } from './moderation.defaults';
import {
  type AutomodRuleKey,
  type LadderStep,
  type ModAction,
  ModAutomodHit,
  ModCase,
  ModSettings,
  type Severity,
} from './entities/moderation.entities';

export const MOD_PREFIX = 'mod';

export interface Actor {
  id: string | null; // null = automod / system
  tag: string;
}

export interface PerformOptions {
  reason?: string;
  minutes?: number | null;
  severity?: Severity | null;
  /** Explicit points (overrides severity); ladder actions use 0. */
  points?: number;
  evidence?: string | null;
  source?: string;
  /** Ban: delete the member's messages of the last N seconds. */
  deleteSeconds?: number;
}

export interface PerformResult {
  ok: boolean;
  error?: string;
  case?: ModCase;
  ladder?: ModCase | null;
}

const ACTION_COLOR: Record<ModAction, number> = {
  warn: 0xffda78,
  timeout: 0xffb58a,
  untimeout: 0x8ddac5,
  kick: 0xff9ac2,
  ban: 0xff6b8b,
  softban: 0xff6b8b,
  unban: 0x8ddac5,
  note: 0xb4a6ff,
};

const ACTION_LABEL: Record<ModAction, string> = {
  warn: 'Warning',
  timeout: 'Timeout',
  untimeout: 'Timeout removed',
  kick: 'Kick',
  ban: 'Ban',
  softban: 'Softban',
  unban: 'Unban',
  note: 'Note',
};

const DEFAULT_DM = 'You received a **{action}** on **{server}**.\nReason: {reason}';

export function fmtMinutes(m: number | null | undefined): string {
  if (!m) return '';
  if (m % 10080 === 0) return `${m / 10080}w`;
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

export function actionLabel(a: ModAction): string {
  return ACTION_LABEL[a];
}

/**
 * Moderation core: settings, permission checks, cases, points with decay,
 * the punishment ladder, DMs to the member and the mod-log card.
 * Every Discord call is best-effort and reported back as a readable error.
 */
@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);

  constructor(
    @Inject(Client) private readonly client: Client,
    @InjectRepository(ModSettings) private readonly settingsRepo: Repository<ModSettings>,
    @InjectRepository(ModCase) private readonly caseRepo: Repository<ModCase>,
    @InjectRepository(ModAutomodHit) private readonly hitRepo: Repository<ModAutomodHit>,
  ) {}

  // ── settings ─────────────────────────────────────────────

  defaults(guildId: string): ModSettings {
    return this.settingsRepo.create({
      guildId,
      enabled: false,
      logChannelId: null,
      modRoleIds: [],
      adminRoleIds: [],
      dmEnabled: true,
      dmTemplate: null,
      reasons: [...DEFAULT_REASONS],
      weightLight: 1,
      weightMedium: 2,
      weightHeavy: 4,
      decayDays: 30,
      ladder: DEFAULT_LADDER.map((s) => ({ ...s })),
      automod: JSON.parse(JSON.stringify(AUTOMOD_DEFAULTS)) as ModSettings['automod'],
      exemptRoleIds: [],
      exemptChannelIds: [],
      reportsEnabled: false,
      reportsChannelId: null,
      reportsPingRoleId: null,
      appealsEnabled: false,
      appealsChannelId: null,
      appealDelayHours: 24,
    });
  }

  private cache = new Map<string, { at: number; row: ModSettings }>();

  async getSettings(guildId: string): Promise<ModSettings> {
    const hit = this.cache.get(guildId);
    if (hit && Date.now() - hit.at < 30_000) return hit.row;
    const row = (await this.settingsRepo.findOne({ where: { guildId } })) ?? this.defaults(guildId);
    // Rules added in later versions get their defaults.
    for (const [k, v] of Object.entries(AUTOMOD_DEFAULTS)) {
      const key = k as AutomodRuleKey;
      if (!row.automod?.[key]) row.automod = { ...(row.automod ?? {}), [key]: JSON.parse(JSON.stringify(v)) };
    }
    this.cache.set(guildId, { at: Date.now(), row });
    return row;
  }

  async updateSettings(guildId: string, patch: Partial<ModSettings>): Promise<ModSettings> {
    const row = await this.getSettings(guildId);
    const next = this.settingsRepo.merge(this.settingsRepo.create({ ...row }), patch, { guildId });
    const saved = await this.settingsRepo.save(next);
    this.cache.delete(guildId);
    return saved;
  }

  weight(s: ModSettings, sev: Severity | null | undefined): number {
    if (sev === 'light') return s.weightLight;
    if (sev === 'heavy') return s.weightHeavy;
    if (sev === 'medium') return s.weightMedium;
    return 0;
  }

  // ── permissions ──────────────────────────────────────────

  /** 'admin' > 'mod' > null. Server owner and Administrator are always admins. */
  async staffLevel(member: GuildMember | null | undefined): Promise<'admin' | 'mod' | null> {
    if (!member) return null;
    if (member.id === member.guild.ownerId) return 'admin';
    const p = member.permissions;
    const s = await this.getSettings(member.guild.id);
    if (p.has(PermissionFlagsBits.Administrator) || p.has(PermissionFlagsBits.ManageGuild)) return 'admin';
    if (s.adminRoleIds.some((r) => member.roles.cache.has(r))) return 'admin';
    if (p.has(PermissionFlagsBits.BanMembers)) return 'admin';
    if (s.modRoleIds.some((r) => member.roles.cache.has(r))) return 'mod';
    if (p.has(PermissionFlagsBits.ModerateMembers) || p.has(PermissionFlagsBits.KickMembers)) return 'mod';
    return null;
  }

  /** Can `actor` act on `target`? Role hierarchy + owner + bot reach. */
  checkTarget(guild: Guild, actor: GuildMember | null, target: GuildMember | null, action: ModAction): string | null {
    if (!target) return action === 'ban' || action === 'unban' || action === 'note' || action === 'warn' ? null : 'This member is not on the server.';
    if (target.id === guild.ownerId) return 'The server owner cannot be punished.';
    if (target.id === this.client.user?.id) return 'I cannot punish myself.';
    if (actor && actor.id === target.id && action !== 'note') return 'You cannot punish yourself.';
    if (actor && actor.id !== guild.ownerId && target.roles.highest.position >= actor.roles.highest.position) {
      return "This member's role is equal to or higher than yours.";
    }
    const me = guild.members.me;
    if (me && ['timeout', 'untimeout', 'kick', 'ban', 'softban'].includes(action)) {
      if (target.roles.highest.position >= me.roles.highest.position) {
        return "This member's role is higher than the Level UP role — move the bot role up.";
      }
    }
    return null;
  }

  // ── cases ────────────────────────────────────────────────

  private async nextNumber(guildId: string): Promise<number> {
    const r = await this.caseRepo
      .createQueryBuilder('c')
      .select('COALESCE(MAX(c.number), 0)', 'max')
      .where('c.guild_id = :guildId', { guildId })
      .getRawOne<{ max: number | string }>();
    return Number(r?.max ?? 0) + 1;
  }

  async createCase(data: Partial<ModCase> & { guildId: string }): Promise<ModCase> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const number = await this.nextNumber(data.guildId);
      try {
        return await this.caseRepo.save(this.caseRepo.create({ ...data, number }));
      } catch (e) {
        if (!String((e as Error).message).includes('duplicate')) throw e;
      }
    }
    throw new Error('Could not allocate a case number');
  }

  findCase(guildId: string, number: number): Promise<ModCase | null> {
    return this.caseRepo.findOne({ where: { guildId, number } });
  }

  userCases(guildId: string, userId: string): Promise<ModCase[]> {
    return this.caseRepo.find({ where: { guildId, userId }, order: { number: 'DESC' }, take: 50 });
  }

  /** Active points: a gap longer than decayDays without new points resets the sum. */
  async points(guildId: string, userId: string, s?: ModSettings): Promise<number> {
    const settings = s ?? (await this.getSettings(guildId));
    const rows = await this.caseRepo.find({
      where: { guildId, userId },
      order: { createdAt: 'ASC' },
      select: ['points', 'createdAt', 'resolved'],
    });
    const decayMs = settings.decayDays > 0 ? settings.decayDays * 86_400_000 : Infinity;
    let total = 0;
    let last = 0;
    for (const r of rows) {
      if (r.resolved || r.points <= 0) continue;
      const t = r.createdAt.getTime();
      if (last && t - last > decayMs) total = 0;
      total += r.points;
      last = t;
    }
    if (last && Date.now() - last > decayMs) return 0;
    return total;
  }

  nextStep(ladder: LadderStep[], pts: number): LadderStep | null {
    return [...ladder].sort((a, b) => a.points - b.points).find((s) => s.points > pts) ?? null;
  }

  // ── actions ──────────────────────────────────────────────

  async perform(
    guild: Guild,
    action: ModAction,
    targetUser: User,
    actor: Actor,
    opts: PerformOptions = {},
  ): Promise<PerformResult> {
    const s = await this.getSettings(guild.id);
    const reason = (opts.reason ?? '').trim().slice(0, 400) || 'No reason given';
    const target = await guild.members.fetch(targetUser.id).catch(() => null);
    const actorMember = actor.id ? await guild.members.fetch(actor.id).catch(() => null) : null;
    const problem = this.checkTarget(guild, actorMember, target, action);
    if (problem) return { ok: false, error: problem };

    const points = opts.points ?? this.weight(s, opts.severity ?? this.defaultSeverity(action));
    const minutes = opts.minutes ?? null;
    const audit = `${actor.tag}: ${reason}`.slice(0, 500);

    // DM first for kick/ban — the member cannot receive it after leaving.
    const willLeave = action === 'kick' || action === 'ban' || action === 'softban';
    if (s.dmEnabled && willLeave && action !== 'softban') {
      await this.dm(guild, targetUser, action, reason, minutes, null, s).catch(() => null);
    }

    try {
      if (action === 'timeout') {
        if (!target) return { ok: false, error: 'This member is not on the server.' };
        await target.timeout(Math.min(minutes ?? 60, 40320) * 60_000, audit);
      } else if (action === 'untimeout') {
        if (!target) return { ok: false, error: 'This member is not on the server.' };
        await target.timeout(null, audit);
      } else if (action === 'kick') {
        if (!target) return { ok: false, error: 'This member is not on the server.' };
        await target.kick(audit);
      } else if (action === 'ban') {
        await guild.members.ban(targetUser.id, { reason: audit, deleteMessageSeconds: opts.deleteSeconds ?? 0 });
      } else if (action === 'softban') {
        await guild.members.ban(targetUser.id, { reason: audit, deleteMessageSeconds: opts.deleteSeconds ?? 86_400 });
        await guild.members.unban(targetUser.id, 'Softban').catch(() => null);
      } else if (action === 'unban') {
        await guild.members.unban(targetUser.id, audit);
      }
    } catch (e) {
      const msg = (e as Error).message;
      this.logger.warn(`${action} failed in ${guild.id}: ${msg}`);
      return { ok: false, error: /Missing Permissions/i.test(msg) ? 'Level UP lacks the permission for this — check the bot role.' : msg };
    }

    const c = await this.createCase({
      guildId: guild.id,
      userId: targetUser.id,
      userTag: targetUser.tag ?? targetUser.username,
      modId: actor.id,
      modTag: actor.tag,
      action,
      reason,
      minutes,
      points: action === 'note' || action === 'unban' || action === 'untimeout' ? 0 : points,
      evidence: opts.evidence?.slice(0, 1000) ?? null,
      source: opts.source ?? 'command',
      expiresAt: action === 'ban' && minutes ? new Date(Date.now() + minutes * 60_000) : null,
    });

    if (s.dmEnabled && !willLeave && ['warn', 'timeout'].includes(action)) {
      await this.dm(guild, targetUser, action, reason, minutes, c.number, s).catch(() => null);
    }
    await this.postLog(guild, c, s).catch((e) => this.logger.warn(`mod log failed: ${(e as Error).message}`));

    let ladder: ModCase | null = null;
    if (c.points > 0 && target) ladder = await this.applyLadder(guild, targetUser, c, s);
    return { ok: true, case: c, ladder };
  }

  private defaultSeverity(action: ModAction): Severity | null {
    if (action === 'warn' || action === 'timeout') return 'medium';
    if (action === 'kick' || action === 'ban' || action === 'softban') return 'heavy';
    return null;
  }

  /** After points were added: run the highest ladder step that was crossed. */
  private async applyLadder(guild: Guild, user: User, c: ModCase, s: ModSettings): Promise<ModCase | null> {
    if (!s.ladder?.length) return null;
    const after = await this.points(guild.id, user.id, s);
    const before = after - c.points;
    const steps = [...s.ladder].sort((a, b) => a.points - b.points).filter((st) => st.points > before && st.points <= after);
    const step = steps.at(-1);
    if (!step) return null;
    const action: ModAction = step.action === 'ban' ? 'ban' : step.action === 'kick' ? 'kick' : 'timeout';
    const res = await this.perform(guild, action, user, { id: null, tag: 'Level UP' }, {
      reason: `Reached ${after} points (case #${c.number})`,
      minutes: step.action === 'kick' ? null : step.minutes || (step.action === 'timeout' ? 60 : null),
      points: 0,
      source: 'ladder',
    });
    return res.case ?? null;
  }

  // ── DMs ──────────────────────────────────────────────────

  private async dm(
    guild: Guild,
    user: User,
    action: ModAction,
    reason: string,
    minutes: number | null,
    caseNumber: number | null,
    s: ModSettings,
  ): Promise<void> {
    const text = (s.dmTemplate || DEFAULT_DM)
      .replaceAll('{action}', `${ACTION_LABEL[action].toLowerCase()}${minutes ? ` (${fmtMinutes(minutes)})` : ''}`)
      .replaceAll('{server}', guild.name)
      .replaceAll('{reason}', reason)
      .replaceAll('{duration}', minutes ? fmtMinutes(minutes) : '—')
      .replaceAll('{case}', caseNumber ? `#${caseNumber}` : '—')
      .slice(0, 1800);
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    if (action === 'ban' && s.appealsEnabled && s.appealsChannelId) {
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`${MOD_PREFIX}/appeal/${guild.id}`).setLabel('Appeal').setEmoji('✋').setStyle(ButtonStyle.Secondary),
        ),
      );
    }
    await user.send({ content: text, components: rows, allowedMentions: { parse: [] } });
  }

  // ── mod log card ─────────────────────────────────────────

  caseEmbed(c: ModCase, points?: number): EmbedBuilder {
    const e = new EmbedBuilder()
      .setColor(ACTION_COLOR[c.action])
      .setAuthor({ name: `CASE #${c.number} · ${ACTION_LABEL[c.action]}${c.minutes ? ` · ${fmtMinutes(c.minutes)}` : ''}` })
      .setDescription(`**Member:** <@${c.userId}> (\`${c.userTag}\`)\n**Reason:** ${c.reason}`)
      .setFooter({ text: `${c.modId ? '🛡 ' + c.modTag : c.source.startsWith('automod') ? '🤖 AutoMod' : '⚙️ ' + c.modTag}${points !== undefined ? ` · ${points} pts` : ''}` })
      .setTimestamp(c.createdAt);
    if (c.evidence) e.addFields({ name: 'Evidence', value: `> ${c.evidence.replaceAll('\n', '\n> ').slice(0, 1000)}` });
    if (c.resolved) e.addFields({ name: 'Status', value: 'Reverted' });
    return e;
  }

  caseButtons(c: ModCase): ActionRowBuilder<ButtonBuilder>[] {
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (!c.resolved && ['warn', 'timeout', 'ban'].includes(c.action)) {
      row.addComponents(new ButtonBuilder().setCustomId(`${MOD_PREFIX}/undo/${c.number}`).setLabel('Undo').setEmoji('↩️').setStyle(ButtonStyle.Secondary));
    }
    if (!c.resolved && c.action === 'timeout') {
      row.addComponents(new ButtonBuilder().setCustomId(`${MOD_PREFIX}/extend/${c.number}`).setLabel('+1 day').setEmoji('⏱️').setStyle(ButtonStyle.Secondary));
    }
    row.addComponents(new ButtonBuilder().setCustomId(`${MOD_PREFIX}/dossier/${c.userId}`).setLabel('Dossier').setEmoji('📂').setStyle(ButtonStyle.Secondary));
    return [row];
  }

  async postLog(guild: Guild, c: ModCase, s?: ModSettings): Promise<void> {
    const settings = s ?? (await this.getSettings(guild.id));
    if (!settings.logChannelId) return;
    const ch = guild.channels.cache.get(settings.logChannelId);
    if (!ch?.isTextBased()) return;
    const pts = await this.points(guild.id, c.userId, settings);
    const msg = await ch.send({ embeds: [this.caseEmbed(c, pts)], components: this.caseButtons(c), allowedMentions: { parse: [] } });
    c.logMessageId = msg.id;
    await this.caseRepo.update({ id: c.id }, { logMessageId: msg.id });
  }

  async refreshLog(guild: Guild, c: ModCase): Promise<void> {
    const s = await this.getSettings(guild.id);
    if (!s.logChannelId || !c.logMessageId) return;
    const ch = guild.channels.cache.get(s.logChannelId);
    if (!ch?.isTextBased()) return;
    const msg = await ch.messages.fetch(c.logMessageId).catch(() => null);
    if (!msg) return;
    const pts = await this.points(guild.id, c.userId, s);
    await msg.edit({ embeds: [this.caseEmbed(c, pts)], components: this.caseButtons(c) }).catch(() => null);
  }

  /** Undo a warn/timeout/ban: lift it on Discord and stop counting its points. */
  async undo(guild: Guild, c: ModCase, actor: Actor): Promise<PerformResult> {
    if (c.resolved) return { ok: false, error: 'This case is already reverted.' };
    if (c.action === 'timeout') {
      const m = await guild.members.fetch(c.userId).catch(() => null);
      await m?.timeout(null, `${actor.tag}: undo case #${c.number}`).catch(() => null);
    } else if (c.action === 'ban') {
      await guild.members.unban(c.userId, `${actor.tag}: undo case #${c.number}`).catch(() => null);
    } else if (c.action !== 'warn') {
      return { ok: false, error: 'This kind of case cannot be undone.' };
    }
    await this.caseRepo.update({ id: c.id }, { resolved: true });
    c.resolved = true;
    await this.refreshLog(guild, c);
    return { ok: true, case: c };
  }

  async setReason(c: ModCase, reason: string, guild?: Guild): Promise<ModCase> {
    c.reason = reason.trim().slice(0, 400) || c.reason;
    await this.caseRepo.update({ id: c.id }, { reason: c.reason });
    if (guild) await this.refreshLog(guild, c);
    return c;
  }

  async deleteCase(c: ModCase): Promise<void> {
    await this.caseRepo.delete({ id: c.id });
  }

  // ── dossier ──────────────────────────────────────────────

  async dossier(guild: Guild, userId: string) {
    const s = await this.getSettings(guild.id);
    const [cases, pts, member, user] = await Promise.all([
      this.userCases(guild.id, userId),
      this.points(guild.id, userId, s),
      guild.members.fetch(userId).catch(() => null),
      this.client.users.fetch(userId).catch(() => null),
    ]);
    const next = this.nextStep(s.ladder, pts);
    const top = Math.max(1, ...s.ladder.map((x) => x.points));
    const risk = pts >= (s.ladder[1]?.points ?? top) ? 'high' : pts >= (s.ladder[0]?.points ?? top) / 2 && pts > 0 ? 'medium' : 'low';
    return { cases, points: pts, next, risk, member, user, ladder: s.ladder };
  }

  dossierEmbed(d: Awaited<ReturnType<ModerationService['dossier']>>, userId: string): EmbedBuilder {
    const riskTxt = { low: '🟢 low', medium: '🟠 medium', high: '🔴 high' }[d.risk];
    const name = d.user?.tag ?? userId;
    const created = d.user ? `<t:${Math.floor(d.user.createdTimestamp / 1000)}:R>` : '—';
    const joined = d.member?.joinedTimestamp ? `<t:${Math.floor(d.member.joinedTimestamp / 1000)}:R>` : 'not on the server';
    const e = new EmbedBuilder()
      .setColor(d.risk === 'high' ? 0xff6b8b : d.risk === 'medium' ? 0xffb58a : 0x8ddac5)
      .setAuthor({ name: `Dossier · ${name}`, iconURL: d.user?.displayAvatarURL() })
      .addFields(
        { name: 'Risk', value: riskTxt ?? '—', inline: true },
        { name: 'Points', value: String(d.points), inline: true },
        { name: 'Next step', value: d.next ? `${d.next.action}${d.next.minutes ? ' ' + fmtMinutes(d.next.minutes) : ''} in ${d.next.points - d.points} pts` : '—', inline: true },
        { name: 'Account created', value: created, inline: true },
        { name: 'Joined', value: joined, inline: true },
        { name: 'Cases', value: String(d.cases.length), inline: true },
      );
    const lines = d.cases.slice(0, 8).map(
      (c) => `\`#${c.number}\` **${ACTION_LABEL[c.action]}**${c.minutes ? ' ' + fmtMinutes(c.minutes) : ''} — ${c.reason.slice(0, 60)} · <t:${Math.floor(c.createdAt.getTime() / 1000)}:R>${c.resolved ? ' · ~~reverted~~' : ''}`,
    );
    e.addFields({ name: 'History', value: lines.join('\n') || 'Clean record ✨' });
    return e;
  }

  // ── automod stats ────────────────────────────────────────

  async recordHit(guildId: string, rule: AutomodRuleKey, userId: string): Promise<void> {
    await this.hitRepo.insert({ guildId, rule, userId }).catch(() => null);
  }

  async overview(guildId: string) {
    const since7 = new Date(Date.now() - 7 * 86_400_000);
    const since14 = new Date(Date.now() - 14 * 86_400_000);
    const since30 = new Date(Date.now() - 30 * 86_400_000);
    const [week, prevWeek, hits, byMod, recent] = await Promise.all([
      this.caseRepo.count({ where: { guildId, createdAt: MoreThanOrEqual(since7) } }),
      this.caseRepo
        .createQueryBuilder('c')
        .where('c.guild_id = :guildId AND c.created_at >= :a AND c.created_at < :b', { guildId, a: since14, b: since7 })
        .getCount(),
      this.hitRepo
        .createQueryBuilder('h')
        .select('h.rule', 'rule')
        .addSelect('COUNT(*)::int', 'n')
        .where('h.guild_id = :guildId AND h.created_at >= :since', { guildId, since: since7 })
        .groupBy('h.rule')
        .orderBy('n', 'DESC')
        .getRawMany<{ rule: string; n: number }>(),
      this.caseRepo
        .createQueryBuilder('c')
        .select("COALESCE(c.mod_tag, 'AutoMod')", 'mod')
        .addSelect('c.mod_id IS NULL', 'auto')
        .addSelect('COUNT(*)::int', 'n')
        .where('c.guild_id = :guildId AND c.created_at >= :since', { guildId, since: since30 })
        .groupBy('c.mod_tag')
        .addGroupBy('c.mod_id IS NULL')
        .orderBy('n', 'DESC')
        .limit(6)
        .getRawMany<{ mod: string; auto: boolean; n: number }>(),
      this.caseRepo.find({ where: { guildId }, order: { number: 'DESC' }, take: 5 }),
    ]);
    return {
      week,
      prevWeek,
      automod: hits.reduce((s, h) => s + h.n, 0),
      topRule: hits[0]?.rule ?? null,
      team: byMod,
      recent,
    };
  }

  /** Automod hit stats are only needed for the last weeks. */
  @Interval(3_600_000)
  async pruneHits(): Promise<void> {
    await this.hitRepo.delete({ createdAt: LessThanOrEqual(new Date(Date.now() - 35 * 86_400_000)) }).catch(() => null);
  }

  // ── temp-ban expiry ──────────────────────────────────────

  @Interval(60_000)
  async expireBans(): Promise<void> {
    const due = await this.caseRepo
      .find({ where: { action: 'ban', resolved: false, expiresAt: LessThanOrEqual(new Date()) }, take: 25 })
      .catch(() => [] as ModCase[]);
    for (const c of due) {
      if (!c.expiresAt) continue;
      const guild = this.client.guilds.cache.get(c.guildId);
      if (!guild) continue;
      await this.caseRepo.update({ id: c.id }, { resolved: true });
      const ok = await guild.members
        .unban(c.userId, `Temporary ban (case #${c.number}) expired`)
        .then(() => true)
        .catch(() => false);
      if (!ok) continue;
      const user = await this.client.users.fetch(c.userId).catch(() => null);
      const u = await this.createCase({
        guildId: c.guildId,
        userId: c.userId,
        userTag: user?.tag ?? c.userTag,
        modId: null,
        modTag: 'Level UP',
        action: 'unban',
        reason: `Temporary ban (case #${c.number}) expired`,
        points: 0,
        source: 'expire',
      });
      await this.postLog(guild, u).catch(() => null);
    }
  }
}
