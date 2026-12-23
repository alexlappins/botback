import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PremiumService } from '../premium/premium.service';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  type Guild,
  type GuildMember,
  type Message,
  type OverwriteResolvable,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type TextChannel,
  type ThreadChannel,
} from 'discord.js';
import { LessThan, Not, Repository } from 'typeorm';

import { TICKET_PRESETS, type PresetKey } from './tickets.presets';
import { Ticket, TicketCategory, TicketMessage, TicketSettings } from './entities/ticket.entities';

export const TK = 'tk';
type Actor = { id: string | null; tag: string };
export type Result<T = Ticket> = { ok: true; ticket: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const hex = (c: string, d: number) => {
  const n = parseInt(String(c ?? '').replace('#', ''), 16);
  return Number.isFinite(n) ? n : d;
};

/** "HH:MM" in a time zone, or null if the zone is invalid. */
export function localMinutes(tz: string, at = new Date()): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const h = Number(parts.find((p) => p.type === 'hour')?.value);
    const m = Number(parts.find((p) => p.type === 'minute')?.value);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
  } catch {
    return null;
  }
}
const toMin = (s: string) => {
  const [h, m] = String(s).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
/** True when `at` is inside working hours (handles ranges over midnight). Invalid tz → always open. */
export function inWorkingHours(s: Pick<TicketSettings, 'hoursOn' | 'hoursFrom' | 'hoursTo' | 'hoursTz'>, at = new Date()): boolean {
  if (!s.hoursOn) return true;
  const now = localMinutes(s.hoursTz, at);
  if (now === null) return true;
  const a = toMin(s.hoursFrom);
  const b = toMin(s.hoursTo);
  if (a === b) return true;
  return a < b ? now >= a && now < b : now >= a || now < b;
}

export function ticketName(cat: Pick<TicketCategory, 'naming'>, number: number, username: string): string {
  const raw = (cat.naming || 'ticket-{number}')
    .replaceAll('{number}', String(number).padStart(4, '0'))
    .replaceAll('{username}', username)
    .replaceAll('{user}', username);
  return (
    raw
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 90) || `ticket-${number}`
  );
}

/**
 * Tickets: panel → (form) → private channel or thread with the member and staff,
 * claim / close with transcript / reopen / delete, applications, timers.
 * Nothing is created on a server until a member presses a panel button.
 */
@Injectable()
export class TicketsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TicketsService.name);
  /** channelId → ticketId for open tickets (message tracking). */
  readonly live = new Map<string, string>();
  private settingsCache = new Map<string, { at: number; row: TicketSettings }>();
  private creating = new Set<string>();

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly config: ConfigService,
    @InjectRepository(TicketSettings) private readonly settingsRepo: Repository<TicketSettings>,
    @InjectRepository(TicketCategory) readonly catRepo: Repository<TicketCategory>,
    @InjectRepository(Ticket) readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(TicketMessage) readonly msgRepo: Repository<TicketMessage>,
    private readonly premium: PremiumService,
  ) {}

  /**
   * Settings as the bot should act on them. Free plan: Premium automation
   * (auto-close, reminders, working hours, priority roles, saved replies) is
   * switched off at runtime; the stored values are kept and work again when
   * Premium returns (Free/Premium split 22.12.2026).
   */
  async runtimeSettings(guildId: string): Promise<TicketSettings> {
    const s = await this.getSettings(guildId);
    if (await this.premium.isPremium(guildId)) return s;
    return Object.assign(Object.create(Object.getPrototypeOf(s)) as TicketSettings, s, {
      autoClose: false,
      nudge: false,
      hoursOn: false,
      priorityRoleIds: [],
      snippets: [],
    });
  }

  /** Form questions that are asked for this topic on the current plan. */
  async planQuestions(guildId: string, cat: Pick<TicketCategory, 'questions'>): Promise<string[]> {
    const max = (await this.premium.limits(guildId)).ticketQuestions;
    return cat.questions.filter((q) => q.trim()).slice(0, max);
  }

  async onApplicationBootstrap() {
    const open = await this.ticketRepo.find({ where: { status: Not('closed'), deleted: false }, select: ['id', 'channelId'] }).catch(() => []);
    for (const t of open) if (t.channelId) this.live.set(t.channelId, t.id);
  }

  // ── settings & categories ────────────────────────────────

  async getSettings(guildId: string): Promise<TicketSettings> {
    const hit = this.settingsCache.get(guildId);
    if (hit && Date.now() - hit.at < 30_000) return hit.row;
    const row = (await this.settingsRepo.findOne({ where: { guildId } })) ?? this.settingsRepo.create({ guildId });
    if (row.enabled === undefined) Object.assign(row, this.defaults());
    this.settingsCache.set(guildId, { at: Date.now(), row });
    return row;
  }

  private defaults(): Partial<TicketSettings> {
    return {
      enabled: false,
      logChannelId: null,
      panelChannelId: null,
      panelMessageId: null,
      panelTitle: '🎫 Need help?',
      panelText: 'Pick a topic below — a private chat with our team opens only for you.',
      panelColor: '#b4a6ff',
      panelStyle: 'buttons',
      maxOpen: 2,
      cooldownMin: 5,
      blockedRoleId: null,
      autoClose: true,
      warnHours: 24,
      closeHours: 48,
      nudge: false,
      nudgeMin: 30,
      nudgeRoleId: null,
      hoursOn: false,
      hoursFrom: '10:00',
      hoursTo: '22:00',
      hoursTz: 'UTC',
      priorityRoleIds: [],
      snippets: [],
      dmTranscript: true,
      rating: true,
      claimLock: false,
      memberCard: true,
      deleteAfterHours: 24,
    };
  }

  async updateSettings(guildId: string, patch: Partial<TicketSettings>): Promise<TicketSettings> {
    const row = await this.getSettings(guildId);
    const saved = await this.settingsRepo.save(this.settingsRepo.merge(this.settingsRepo.create({ ...row }), patch, { guildId }));
    this.settingsCache.delete(guildId);
    return saved;
  }

  categories(guildId: string): Promise<TicketCategory[]> {
    return this.catRepo.find({ where: { guildId }, order: { position: 'ASC' } });
  }

  async applyPreset(guildId: string, key: PresetKey): Promise<TicketCategory[]> {
    const preset = TICKET_PRESETS[key];
    if (!preset) return this.categories(guildId);
    const have = await this.categories(guildId);
    const room = Math.max(0, (await this.premium.limits(guildId)).ticketTopics - have.length);
    const rows = preset.slice(0, room).map((p, i) => this.catRepo.create({ ...p, guildId, position: have.length + i }));
    await this.catRepo.save(rows);
    return this.categories(guildId);
  }

  // ── permissions ──────────────────────────────────────────

  isAdmin(m: GuildMember): boolean {
    return m.id === m.guild.ownerId || m.permissions.has(PermissionFlagsBits.Administrator) || m.permissions.has(PermissionFlagsBits.ManageGuild);
  }

  async isStaff(m: GuildMember, categoryId?: string | null): Promise<boolean> {
    if (this.isAdmin(m) || m.permissions.has(PermissionFlagsBits.ManageChannels)) return true;
    const cats = categoryId ? await this.catRepo.find({ where: { id: categoryId } }) : await this.categories(m.guild.id);
    return cats.some((c) => c.staffRoleIds.some((r) => m.roles.cache.has(r)));
  }

  // ── panel ────────────────────────────────────────────────

  panelMessage(s: TicketSettings, cats: TicketCategory[]) {
    const embed = new EmbedBuilder().setColor(hex(s.panelColor, 0xb4a6ff)).setTitle(s.panelTitle.slice(0, 256)).setDescription(s.panelText.slice(0, 4000));
    const list = cats.slice(0, 25);
    const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [];
    if (s.panelStyle === 'menu') {
      rows.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`${TK}/pick`)
            .setPlaceholder('Choose a topic…')
            .addOptions(
              list.map((c) => ({
                label: c.name.slice(0, 100),
                value: c.id,
                description: c.description ? c.description.slice(0, 100) : undefined,
                emoji: this.emojiOrUndefined(c.emoji),
              })),
            ),
        ),
      );
    } else {
      for (let i = 0; i < list.length; i += 5) {
        rows.push(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            list.slice(i, i + 5).map((c) => {
              const b = new ButtonBuilder().setCustomId(`${TK}/open/${c.id}`).setLabel(c.name.slice(0, 80)).setStyle(ButtonStyle.Secondary);
              const e = this.emojiOrUndefined(c.emoji);
              if (e) b.setEmoji(e);
              return b;
            }),
          ),
        );
      }
    }
    return { embeds: [embed], components: rows };
  }

  private emojiOrUndefined(e: string): string | undefined {
    const v = String(e ?? '').trim();
    if (!v) return undefined;
    if (/^<a?:\w+:\d+>$/.test(v)) return v;
    return /\p{Extended_Pictographic}/u.test(v) && v.length <= 16 ? v : undefined;
  }

  async publishPanel(guild: Guild, channelId: string): Promise<{ ok: boolean; error?: string; messageId?: string }> {
    const s = await this.getSettings(guild.id);
    // Free plan shows the first 3 topics; extra topics stay saved for Premium.
    const cats = (await this.categories(guild.id)).slice(0, (await this.premium.limits(guild.id)).ticketTopics);
    if (!cats.length) return { ok: false, error: 'Add at least one category first.' };
    const ch = guild.channels.cache.get(channelId);
    if (!ch || ch.type !== ChannelType.GuildText) return { ok: false, error: 'Pick a text channel.' };
    const payload = this.panelMessage(s, cats);
    let msg: Message | null = null;
    if (s.panelMessageId && s.panelChannelId === channelId) {
      const old = await (ch as TextChannel).messages.fetch(s.panelMessageId).catch(() => null);
      if (old) msg = await old.edit(payload).catch(() => null);
    }
    if (!msg) {
      msg = await (ch as TextChannel).send(payload).catch((e) => {
        this.logger.warn(`panel send failed: ${(e as Error).message}`);
        return null;
      });
      if (!msg) return { ok: false, error: 'Level UP cannot post in this channel — check its permissions.' };
      if (s.panelMessageId && s.panelChannelId && s.panelChannelId !== channelId) {
        const oldCh = guild.channels.cache.get(s.panelChannelId);
        if (oldCh?.isTextBased()) await oldCh.messages.delete(s.panelMessageId).catch(() => null);
      }
    }
    await this.updateSettings(guild.id, { panelChannelId: channelId, panelMessageId: msg.id });
    return { ok: true, messageId: msg.id };
  }

  // ── opening ──────────────────────────────────────────────

  /** Why this member can't open a ticket now, or null. */
  async openBlocker(member: GuildMember, cat: TicketCategory, s: TicketSettings): Promise<string | null> {
    if (!s.enabled) return 'Tickets are turned off on this server.';
    if (s.blockedRoleId && member.roles.cache.has(s.blockedRoleId)) return 'You are not allowed to open tickets here.';
    const open = await this.ticketRepo.count({ where: { guildId: member.guild.id, userId: member.id, status: Not('closed') } });
    if (open >= s.maxOpen) return `You already have ${open} open ticket(s). Please use ${open > 1 ? 'one of them' : 'it'}.`;
    if (s.cooldownMin > 0) {
      const last = await this.ticketRepo.findOne({ where: { guildId: member.guild.id, userId: member.id }, order: { createdAt: 'DESC' } });
      const left = last ? last.createdAt.getTime() + s.cooldownMin * 60_000 - Date.now() : 0;
      if (left > 0) return `Please wait ${Math.ceil(left / 60_000)} min before opening another ticket.`;
    }
    if (cat.mode === 'thread' && !cat.threadChannelId) return 'This topic is not set up yet — tell an admin.';
    return null;
  }

  private async nextNumber(guildId: string): Promise<number> {
    const r = await this.ticketRepo
      .createQueryBuilder('t')
      .select('COALESCE(MAX(t.number), 0)', 'max')
      .where('t.guild_id = :guildId', { guildId })
      .getRawOne<{ max: number | string }>();
    return Number(r?.max ?? 0) + 1;
  }

  async open(member: GuildMember, cat: TicketCategory, answers: { q: string; a: string }[]): Promise<Result> {
    const key = `${member.guild.id}:${member.id}`;
    if (this.creating.has(key)) return fail('Your ticket is being created…');
    this.creating.add(key);
    try {
      const s = await this.runtimeSettings(member.guild.id);
      const premium = await this.premium.isPremium(member.guild.id);
      const blocker = await this.openBlocker(member, cat, s);
      if (blocker) return fail(blocker);
      const guild = member.guild;
      const me = guild.members.me;
      if (!me) return fail('Level UP is not ready yet, try again in a moment.');

      let ticket: Ticket | null = null;
      for (let attempt = 0; attempt < 5 && !ticket; attempt += 1) {
        const number = await this.nextNumber(guild.id);
        try {
          ticket = await this.ticketRepo.save(
            this.ticketRepo.create({
              guildId: guild.id,
              number,
              categoryId: cat.id,
              categoryName: cat.name,
              categoryEmoji: cat.emoji,
              userId: member.id,
              userTag: member.user.tag ?? member.user.username,
              mode: cat.mode,
              status: cat.isApplication && premium ? 'review' : 'open',
              priority: s.priorityRoleIds.some((r) => member.roles.cache.has(r)),
              answers,
              lastUserAt: new Date(),
            }),
          );
        } catch (e) {
          if (!String((e as Error).message).includes('duplicate')) throw e;
        }
      }
      if (!ticket) return fail('Could not create the ticket, try again.');

      const name = ticketName(cat, ticket.number, member.user.username);
      let channelId: string | null = null;
      try {
        if (cat.mode === 'thread') {
          const parent = guild.channels.cache.get(cat.threadChannelId!);
          if (!parent || parent.type !== ChannelType.GuildText) throw new Error('The channel for ticket threads is missing.');
          const thread = await (parent as TextChannel).threads.create({
            name,
            type: ChannelType.PrivateThread,
            invitable: false,
            autoArchiveDuration: 10080,
            reason: `Ticket #${ticket.number} by ${ticket.userTag}`,
          });
          await thread.members.add(member.id);
          await this.addStaffToThread(guild, thread, cat);
          channelId = thread.id;
        } else {
          const perms = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks];
          const overwrites: OverwriteResolvable[] = [
            { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
            { id: member.id, allow: perms },
            { id: me.id, allow: [...perms, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages] },
            ...cat.staffRoleIds.filter((r) => guild.roles.cache.has(r)).map((r) => ({ id: r, allow: [...perms, PermissionFlagsBits.ManageMessages] })),
          ];
          const parent = cat.parentId && guild.channels.cache.get(cat.parentId)?.type === ChannelType.GuildCategory ? cat.parentId : undefined;
          const ch = await guild.channels.create({
            name,
            type: ChannelType.GuildText,
            parent,
            permissionOverwrites: overwrites,
            topic: `Ticket #${ticket.number} · ${cat.name} · ${ticket.userTag}`,
            reason: `Ticket #${ticket.number} by ${ticket.userTag}`,
          });
          channelId = ch.id;
        }
      } catch (e) {
        await this.ticketRepo.delete({ id: ticket.id });
        const msg = (e as Error).message;
        this.logger.warn(`ticket create failed in ${guild.id}: ${msg}`);
        return fail(/Missing Permissions|Missing Access/i.test(msg) ? 'Level UP lacks permissions to create the ticket (Manage Channels / Manage Threads) — tell an admin.' : msg);
      }

      ticket.channelId = channelId;
      await this.ticketRepo.update({ id: ticket.id }, { channelId });
      this.live.set(channelId!, ticket.id);

      const ch = guild.channels.cache.get(channelId!) ?? (await guild.channels.fetch(channelId!).catch(() => null));
      if (ch?.isTextBased()) {
        await ch
          .send({
            content: [`<@${member.id}>`, ...cat.staffRoleIds.map((r) => `<@&${r}>`)].join(' '),
            embeds: [this.welcomeEmbed(ticket, cat)],
            components: this.ticketButtons(ticket, cat, s),
            allowedMentions: { users: [member.id], roles: cat.staffRoleIds },
          })
          .catch(() => null);
        if (!inWorkingHours(s)) {
          await ch.send({ content: `🌙 We're outside working hours right now — the team replies from **${s.hoursFrom}** (${s.hoursTz}).` }).catch(() => null);
        }
      }
      await this.log(guild, s, new EmbedBuilder().setColor(0xb4a6ff).setDescription(`📬 **Ticket #${ticket.number}** opened by <@${member.id}> · ${cat.emoji} ${cat.name}${ticket.priority ? ' · ⭐ priority' : ''}\n<#${channelId}>`));
      return { ok: true, ticket };
    } finally {
      this.creating.delete(key);
    }
  }

  private async addStaffToThread(guild: Guild, thread: ThreadChannel, cat: TicketCategory) {
    let added = 0;
    for (const r of cat.staffRoleIds) {
      const role = guild.roles.cache.get(r);
      if (!role) continue;
      for (const m of role.members.values()) {
        if (added >= 50) return;
        if (m.user.bot) continue;
        await thread.members.add(m.id).catch(() => null);
        added += 1;
      }
    }
  }

  welcomeEmbed(t: Ticket, cat: Pick<TicketCategory, 'name' | 'emoji' | 'welcome'>): EmbedBuilder {
    const e = new EmbedBuilder()
      .setColor(t.priority ? 0xffda78 : 0xb4a6ff)
      .setTitle(`${cat.emoji} ${cat.name} · #${t.number}${t.priority ? ' · ⭐ priority' : ''}`.slice(0, 256))
      .setDescription(
        (cat.welcome || '')
          .replaceAll('{user}', `<@${t.userId}>`)
          .replaceAll('{number}', String(t.number))
          .replaceAll('{category}', cat.name)
          .replaceAll('{staff}', t.claimedBy ? `<@${t.claimedBy}>` : 'the team')
          .slice(0, 4000) || '\u200b',
      )
      .setTimestamp(t.createdAt);
    for (const a of t.answers.slice(0, 5)) e.addFields({ name: a.q.slice(0, 256) || '—', value: a.a.slice(0, 1024) || '—' });
    if (t.claimedTag) e.setFooter({ text: `Claimed by ${t.claimedTag}` });
    return e;
  }

  ticketButtons(t: Ticket, cat: Pick<TicketCategory, 'isApplication'> | null, s: TicketSettings) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (cat?.isApplication && t.status === 'review') {
      row.addComponents(
        new ButtonBuilder().setCustomId(`${TK}/approve/${t.id}`).setLabel('Approve').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${TK}/deny/${t.id}`).setLabel('Deny').setEmoji('⛔').setStyle(ButtonStyle.Secondary),
      );
    } else if (!t.claimedBy) {
      row.addComponents(new ButtonBuilder().setCustomId(`${TK}/claim/${t.id}`).setLabel('Claim').setEmoji('🙋').setStyle(ButtonStyle.Secondary));
    }
    if (s.memberCard) row.addComponents(new ButtonBuilder().setCustomId(`${TK}/who/${t.id}`).setLabel('Who is this').setEmoji('👤').setStyle(ButtonStyle.Secondary));
    row.addComponents(new ButtonBuilder().setCustomId(`${TK}/close/${t.id}`).setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Danger));
    return [row];
  }

  // ── staff actions ────────────────────────────────────────

  async claim(t: Ticket, staff: GuildMember): Promise<Result> {
    if (t.status === 'closed') return fail('This ticket is closed.');
    if (t.claimedBy) return fail(t.claimedBy === staff.id ? 'You already claimed it.' : `Already claimed by ${t.claimedTag}.`);
    t.claimedBy = staff.id;
    t.claimedTag = staff.user.tag ?? staff.user.username;
    if (t.status === 'open') t.status = 'claimed';
    await this.ticketRepo.update({ id: t.id }, { claimedBy: t.claimedBy, claimedTag: t.claimedTag, status: t.status });
    const s = await this.getSettings(t.guildId);
    const cat = t.categoryId ? await this.catRepo.findOne({ where: { id: t.categoryId } }) : null;
    if (s.claimLock && t.mode === 'channel' && cat) {
      const ch = staff.guild.channels.cache.get(t.channelId ?? '') as TextChannel | undefined;
      if (ch) {
        for (const r of cat.staffRoleIds) await ch.permissionOverwrites.edit(r, { SendMessages: false }).catch(() => null);
        await ch.permissionOverwrites.edit(staff.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }).catch(() => null);
      }
    }
    return { ok: true, ticket: t };
  }

  async transfer(t: Ticket, to: GuildMember): Promise<Result> {
    if (t.status === 'closed') return fail('This ticket is closed.');
    const prev = t.claimedBy;
    t.claimedBy = null;
    const r = await this.claim(t, to);
    if (r.ok && prev && t.mode === 'channel') {
      const ch = to.guild.channels.cache.get(t.channelId ?? '') as TextChannel | undefined;
      await ch?.permissionOverwrites.delete(prev).catch(() => null);
    }
    return r;
  }

  async close(guild: Guild, t: Ticket, actor: Actor, reason: string | null): Promise<Result> {
    if (t.status === 'closed') return fail('This ticket is already closed.');
    const s = await this.getSettings(guild.id);
    const ch = t.channelId ? (guild.channels.cache.get(t.channelId) ?? (await guild.channels.fetch(t.channelId).catch(() => null))) : null;
    if (ch?.isTextBased()) await this.saveTranscript(guild, t, ch as TextChannel | ThreadChannel).catch((e) => this.logger.warn(`transcript failed: ${(e as Error).message}`));
    t.status = 'closed';
    t.closedAt = new Date();
    t.closedBy = actor.tag;
    t.closeReason = reason?.slice(0, 400) || null;
    t.transcriptToken = t.transcriptToken ?? randomBytes(18).toString('base64url');
    await this.ticketRepo.update({ id: t.id }, { status: 'closed', closedAt: t.closedAt, closedBy: t.closedBy, closeReason: t.closeReason, transcriptToken: t.transcriptToken });
    if (t.channelId) this.live.delete(t.channelId);

    // Take the member out; staff keep it for reopen / delete.
    if (ch) {
      if (t.mode === 'thread' && ch.isThread()) {
        await ch.members.remove(t.userId).catch(() => null);
      } else if (ch.type === ChannelType.GuildText) {
        await (ch as TextChannel).permissionOverwrites.delete(t.userId).catch(() => null);
      }
      if (ch.isTextBased()) {
        await ch
          .send({
            embeds: [
              new EmbedBuilder()
                .setColor(0x8ddac5)
                .setDescription(`🔒 Ticket closed by **${actor.tag}**${t.closeReason ? `\nReason: ${t.closeReason}` : ''}${s.deleteAfterHours ? `\nThis ${t.mode === 'thread' ? 'thread' : 'channel'} is deleted in ${s.deleteAfterHours} h.` : ''}`),
            ],
            components: [
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setCustomId(`${TK}/reopen/${t.id}`).setLabel('Reopen').setEmoji('🔓').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setLabel('Transcript').setEmoji('📄').setStyle(ButtonStyle.Link).setURL(this.transcriptUrl(t)),
                new ButtonBuilder().setCustomId(`${TK}/delete/${t.id}`).setLabel('Delete now').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
              ),
            ],
          })
          .catch(() => null);
      }
      if (t.mode === 'thread' && ch.isThread()) await ch.setLocked(true).catch(() => null);
    }

    await this.log(
      guild,
      s,
      new EmbedBuilder()
        .setColor(0x8ddac5)
        .setDescription(
          `🔒 **Ticket #${t.number}** closed · ${t.categoryEmoji} ${t.categoryName}\nMember: <@${t.userId}> · Closed by ${actor.tag}${t.claimedTag ? ` · Handled by ${t.claimedTag}` : ''}${t.closeReason ? `\nReason: ${t.closeReason}` : ''}\n[Transcript](${this.transcriptUrl(t)})`,
        ),
    );

    if (s.dmTranscript || s.rating) {
      const user = await this.client.users.fetch(t.userId).catch(() => null);
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      if (s.rating) {
        rows.push(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            [1, 2, 3, 4, 5].map((n) => new ButtonBuilder().setCustomId(`${TK}/rate/${t.id}/${n}`).setLabel('⭐'.repeat(n)).setStyle(n === 5 ? ButtonStyle.Success : ButtonStyle.Secondary)),
          ),
        );
      }
      if (s.dmTranscript) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setLabel('Transcript').setEmoji('📄').setStyle(ButtonStyle.Link).setURL(this.transcriptUrl(t))));
      await user
        ?.send({
          content: `Your ticket **#${t.number}** on **${guild.name}** was closed.${t.closeReason ? `\nReason: ${t.closeReason}` : ''}${s.rating ? '\nHow did we do?' : ''}`,
          components: rows,
        })
        .catch(() => null);
    }
    return { ok: true, ticket: t };
  }

  async reopen(guild: Guild, t: Ticket, actor: Actor): Promise<Result> {
    if (t.status !== 'closed') return fail('This ticket is open.');
    if (t.deleted || !t.channelId) return fail('The ticket channel is already deleted.');
    const ch = guild.channels.cache.get(t.channelId) ?? (await guild.channels.fetch(t.channelId).catch(() => null));
    if (!ch) return fail('The ticket channel is already deleted.');
    if (t.mode === 'thread' && ch.isThread()) {
      await ch.setLocked(false).catch(() => null);
      await ch.setArchived(false).catch(() => null);
      await ch.members.add(t.userId).catch(() => null);
    } else if (ch.type === ChannelType.GuildText) {
      await (ch as TextChannel).permissionOverwrites
        .edit(t.userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true })
        .catch(() => null);
    }
    t.status = t.claimedBy ? 'claimed' : 'open';
    t.closedAt = null;
    t.warnedAt = null;
    t.lastUserAt = new Date();
    await this.ticketRepo.update({ id: t.id }, { status: t.status, closedAt: null, warnedAt: null, lastUserAt: t.lastUserAt });
    this.live.set(t.channelId, t.id);
    if (ch.isTextBased()) await ch.send({ content: `🔓 Ticket reopened by **${actor.tag}** · <@${t.userId}>`, allowedMentions: { users: [t.userId] } }).catch(() => null);
    return { ok: true, ticket: t };
  }

  async deleteChannel(guild: Guild, t: Ticket): Promise<void> {
    if (t.channelId) {
      const ch = guild.channels.cache.get(t.channelId) ?? (await guild.channels.fetch(t.channelId).catch(() => null));
      await ch?.delete(`Ticket #${t.number} deleted`).catch(() => null);
      this.live.delete(t.channelId);
    }
    await this.ticketRepo.update({ id: t.id }, { deleted: true });
  }

  async approve(guild: Guild, t: Ticket, actor: GuildMember): Promise<Result> {
    const cat = t.categoryId ? await this.catRepo.findOne({ where: { id: t.categoryId } }) : null;
    let note = '';
    if (cat?.approveRoleId) {
      const member = await guild.members.fetch(t.userId).catch(() => null);
      const role = guild.roles.cache.get(cat.approveRoleId);
      if (!member) return fail('The member left the server.');
      if (!role) return fail('The role for approved applications is missing — pick it again in the dashboard.');
      const ok = await member.roles
        .add(role, `Application #${t.number} approved by ${actor.user.tag}`)
        .then(() => true)
        .catch(() => false);
      if (!ok) return fail("Level UP can't give this role — move the Level UP role above it.");
      note = ` and got the **${role.name}** role`;
    }
    const user = await this.client.users.fetch(t.userId).catch(() => null);
    await user?.send(`✅ Your application on **${guild.name}** was approved${note}! 🎉`).catch(() => null);
    return this.close(guild, t, { id: actor.id, tag: actor.user.tag }, 'Application approved');
  }

  async deny(guild: Guild, t: Ticket, actor: GuildMember, reason: string): Promise<Result> {
    const user = await this.client.users.fetch(t.userId).catch(() => null);
    await user?.send(`⛔ Your application on **${guild.name}** was not approved.${reason ? `\nReason: ${reason}` : ''}`).catch(() => null);
    return this.close(guild, t, { id: actor.id, tag: actor.user.tag }, `Application denied${reason ? `: ${reason}` : ''}`);
  }

  async rate(t: Ticket, n: number): Promise<boolean> {
    if (t.rating || n < 1 || n > 5) return false;
    await this.ticketRepo.update({ id: t.id }, { rating: n });
    const guild = this.client.guilds.cache.get(t.guildId);
    if (guild) {
      const s = await this.getSettings(t.guildId);
      await this.log(guild, s, new EmbedBuilder().setColor(0xffda78).setDescription(`${'⭐'.repeat(n)} **Ticket #${t.number}** rated by <@${t.userId}>${t.claimedTag ? ` · handled by ${t.claimedTag}` : ''}`));
    }
    return true;
  }

  // ── transcripts ──────────────────────────────────────────

  transcriptUrl(t: Ticket): string {
    const base = (this.config.get<string>('FRONTEND_URL') ?? 'https://lvl-up.bot').replace(/\/$/, '');
    return `${base}/t/${t.transcriptToken ?? 'pending'}`;
  }

  private async saveTranscript(guild: Guild, t: Ticket, ch: TextChannel | ThreadChannel) {
    const all: Message[] = [];
    let before: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const batch = await ch.messages.fetch({ limit: 100, before }).catch(() => null);
      if (!batch || batch.size === 0) break;
      all.push(...batch.values());
      before = batch.last()?.id;
      if (batch.size < 100) break;
    }
    all.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const have = await this.msgRepo.count({ where: { ticketId: t.id } });
    const already = have ? await this.msgRepo.find({ where: { ticketId: t.id }, select: ['createdAt'], order: { createdAt: 'DESC' }, take: 1 }) : [];
    const after = already[0]?.createdAt.getTime() ?? 0;
    const dir = join(process.cwd(), 'uploads', 'tickets', t.id);
    // Saving images into the transcript is Premium; free keeps Discord's links.
    let saved = (await this.premium.isPremium(t.guildId)) ? 0 : Number.MAX_SAFE_INTEGER;
    const rows: Partial<TicketMessage>[] = [];
    for (const m of all) {
      if (m.createdTimestamp <= after) continue;
      const attachments: TicketMessage['attachments'] = [];
      for (const a of m.attachments.values()) {
        let url = a.url;
        if (saved < 25 && a.size <= 8 * 1024 * 1024) {
          try {
            const res = await fetch(a.url);
            if (res.ok) {
              await mkdir(dir, { recursive: true });
              const safe = `${m.id}-${a.name.replace(/[^\w.-]+/g, '_')}`.slice(0, 120);
              await writeFile(join(dir, safe), Buffer.from(await res.arrayBuffer()));
              url = `/api/uploads/tickets/${t.id}/${safe}`;
              saved += 1;
            }
          } catch {
            /* keep CDN url */
          }
        }
        attachments.push({ name: a.name, url, contentType: a.contentType });
      }
      const member = m.member;
      rows.push({
        ticketId: t.id,
        authorId: m.author.id,
        authorName: (member?.displayName ?? m.author.globalName ?? m.author.username).slice(0, 80),
        authorAvatar: m.author.displayAvatarURL({ size: 64 }),
        isBot: m.author.bot,
        isStaff: !m.author.bot && m.author.id !== t.userId,
        content: m.content ?? '',
        embeds: (m.embeds ?? []).slice(0, 3).map((e) => ({
          title: e.title ?? undefined,
          description: e.description ?? undefined,
          fields: (e.fields ?? []).slice(0, 10).map((f) => ({ name: f.name, value: f.value })),
        })),
        attachments,
        createdAt: m.createdAt,
      });
    }
    for (let i = 0; i < rows.length; i += 200) await this.msgRepo.insert(rows.slice(i, i + 200) as TicketMessage[]);
    void guild;
  }

  // ── member card ──────────────────────────────────────────

  memberCardEmbed(
    t: Ticket,
    data: {
      user: { tag: string; avatar: string; createdAt: Date } | null;
      joinedAt: Date | null;
      level: number | null;
      modPoints: number | null;
      modCases: { number: number; action: string; reason: string }[];
      twitch: string | null;
      previous: Ticket[];
    },
  ): EmbedBuilder {
    const rel = (d: Date | null) => (d ? `<t:${Math.floor(d.getTime() / 1000)}:R>` : '—');
    const e = new EmbedBuilder()
      .setColor(0xb4a6ff)
      .setAuthor({ name: `Who is ${data.user?.tag ?? t.userTag}`, iconURL: data.user?.avatar })
      .addFields(
        { name: 'Level', value: data.level !== null ? String(data.level) : '—', inline: true },
        { name: 'Mod points', value: data.modPoints !== null ? String(data.modPoints) : '—', inline: true },
        { name: 'Tickets', value: String(data.previous.length + 1), inline: true },
        { name: 'On the server since', value: rel(data.joinedAt), inline: true },
        { name: 'Account created', value: rel(data.user?.createdAt ?? null), inline: true },
        { name: 'Twitch', value: data.twitch ? `[${data.twitch}](https://twitch.tv/${data.twitch})` : 'not linked', inline: true },
      );
    if (data.modCases.length) e.addFields({ name: 'Recent cases', value: data.modCases.map((c) => `\`#${c.number}\` ${c.action} — ${c.reason.slice(0, 60)}`).join('\n') });
    if (data.previous.length) {
      e.addFields({
        name: 'Previous tickets',
        value: data.previous
          .slice(0, 4)
          .map((p) => `\`#${p.number}\` ${p.categoryEmoji} ${p.categoryName}${p.rating ? ` · ${'★'.repeat(p.rating)}` : ''} · <t:${Math.floor(p.createdAt.getTime() / 1000)}:R>`)
          .join('\n'),
      });
    }
    return e;
  }

  // ── message tracking & timers ────────────────────────────

  async onTicketMessage(m: Message) {
    const id = this.live.get(m.channelId);
    if (!id || m.author.bot || m.system) return;
    const t = await this.ticketRepo.findOne({ where: { id } });
    if (!t || t.status === 'closed') return;
    const now = new Date();
    if (m.author.id === t.userId) {
      await this.ticketRepo.update({ id }, { lastUserAt: now, warnedAt: null });
    } else {
      await this.ticketRepo.update({ id }, { lastStaffAt: now, warnedAt: null, ...(t.firstResponseAt ? {} : { firstResponseAt: now }) });
    }
  }

  @Interval(60_000)
  async sweep(): Promise<void> {
    const now = Date.now();
    const active = await this.ticketRepo.find({ where: { status: Not('closed'), deleted: false }, take: 500 }).catch(() => [] as Ticket[]);
    const byGuild = new Map<string, Ticket[]>();
    for (const t of active) byGuild.set(t.guildId, [...(byGuild.get(t.guildId) ?? []), t]);
    for (const [guildId, list] of byGuild) {
      const guild = this.client.guilds.cache.get(guildId);
      if (!guild) continue;
      const s = await this.runtimeSettings(guildId);
      if (!s.enabled) continue;
      for (const t of list) {
        const ch = t.channelId ? guild.channels.cache.get(t.channelId) : null;
        if (!ch?.isTextBased()) continue;
        // Nudge: nobody from staff answered yet.
        if (s.nudge && !t.firstResponseAt && !t.nudgedAt && now - t.createdAt.getTime() > s.nudgeMin * 60_000 && inWorkingHours(s)) {
          const cat = t.categoryId ? await this.catRepo.findOne({ where: { id: t.categoryId } }) : null;
          const roles = s.nudgeRoleId ? [s.nudgeRoleId] : (cat?.staffRoleIds ?? []);
          await ch
            .send({ content: `⏰ ${roles.map((r) => `<@&${r}>`).join(' ')} ticket #${t.number} is waiting for a reply for ${s.nudgeMin} min.`, allowedMentions: { roles } })
            .catch(() => null);
          await this.ticketRepo.update({ id: t.id }, { nudgedAt: new Date() });
        }
        // Auto-close: staff answered, member went silent.
        if (s.autoClose && t.status !== 'review' && t.lastStaffAt && (!t.lastUserAt || t.lastStaffAt > t.lastUserAt)) {
          const silent = now - t.lastStaffAt.getTime();
          if (silent > s.closeHours * 3_600_000) {
            await this.close(guild, t, { id: null, tag: 'Level UP' }, `No reply for ${s.closeHours} h`);
          } else if (!t.warnedAt && silent > s.warnHours * 3_600_000) {
            await ch
              .send({ content: `<@${t.userId}> is everything solved? This ticket closes automatically in ${s.closeHours - s.warnHours} h if there's no reply.`, allowedMentions: { users: [t.userId] } })
              .catch(() => null);
            await this.ticketRepo.update({ id: t.id }, { warnedAt: new Date() });
          }
        }
      }
    }
    // Delete closed tickets' channels after the grace period.
    const closed = await this.ticketRepo
      .find({ where: { status: 'closed', deleted: false, closedAt: LessThan(new Date(now - 3_600_000)) }, take: 100 })
      .catch(() => [] as Ticket[]);
    for (const t of closed) {
      const s = await this.getSettings(t.guildId);
      if (!s.deleteAfterHours || !t.closedAt || now - t.closedAt.getTime() < s.deleteAfterHours * 3_600_000) continue;
      const guild = this.client.guilds.cache.get(t.guildId);
      if (guild) await this.deleteChannel(guild, t);
    }
  }

  async log(guild: Guild, s: TicketSettings, embed: EmbedBuilder) {
    if (!s.logChannelId) return;
    const ch = guild.channels.cache.get(s.logChannelId);
    if (ch?.isTextBased()) await ch.send({ embeds: [embed.setTimestamp(new Date())], allowedMentions: { parse: [] } }).catch(() => null);
  }

  byChannel(channelId: string) {
    return this.ticketRepo.findOne({ where: { channelId, deleted: false }, order: { createdAt: 'DESC' } });
  }

  previousTickets(guildId: string, userId: string, excludeId: string) {
    return this.ticketRepo.find({ where: { guildId, userId, id: Not(excludeId) }, order: { createdAt: 'DESC' }, take: 5 });
  }

  /** Overview numbers for the dashboard. */
  async overview(guildId: string) {
    const d7 = new Date(Date.now() - 7 * 86_400_000);
    const d14 = new Date(Date.now() - 14 * 86_400_000);
    const d30 = new Date(Date.now() - 30 * 86_400_000);
    const q = (sql: string, params: unknown[]) => this.ticketRepo.query(sql, params) as Promise<Record<string, unknown>[]>;
    const [open, frt, closed7, closedPrev, rate, team] = await Promise.all([
      this.ticketRepo.find({ where: { guildId, status: Not('closed'), deleted: false }, order: { priority: 'DESC', createdAt: 'ASC' }, take: 50 }),
      q(`SELECT AVG(EXTRACT(EPOCH FROM (first_response_at - created_at)))::float AS s FROM tickets WHERE guild_id=$1 AND first_response_at IS NOT NULL AND created_at >= $2`, [guildId, d7]),
      q(`SELECT COUNT(*)::int AS n FROM tickets WHERE guild_id=$1 AND status='closed' AND closed_at >= $2`, [guildId, d7]),
      q(`SELECT COUNT(*)::int AS n FROM tickets WHERE guild_id=$1 AND status='closed' AND closed_at >= $2 AND closed_at < $3`, [guildId, d14, d7]),
      q(`SELECT AVG(rating)::float AS a, COUNT(rating)::int AS n FROM tickets WHERE guild_id=$1 AND rating IS NOT NULL AND created_at >= $2`, [guildId, d30]),
      q(
        `SELECT claimed_tag AS tag, COUNT(*)::int AS n, AVG(EXTRACT(EPOCH FROM (first_response_at - created_at)))::float AS frt, AVG(rating)::float AS rating
         FROM tickets WHERE guild_id=$1 AND claimed_tag IS NOT NULL AND created_at >= $2 GROUP BY claimed_tag ORDER BY n DESC LIMIT 6`,
        [guildId, d30],
      ),
    ]);
    return {
      open,
      waitingLong: open.filter((t) => !t.firstResponseAt && Date.now() - t.createdAt.getTime() > 30 * 60_000).length,
      firstResponseSec: (frt[0]?.s as number | null) ?? null,
      closed7: Number(closed7[0]?.n ?? 0),
      closedPrev: Number(closedPrev[0]?.n ?? 0),
      rating: (rate[0]?.a as number | null) ?? null,
      ratings: Number(rate[0]?.n ?? 0),
      team: team.map((r) => ({ tag: String(r.tag), n: Number(r.n), frtSec: (r.frt as number | null) ?? null, rating: (r.rating as number | null) ?? null })),
    };
  }
}
