import { BadRequestException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, Client, DiscordAPIError, type Guild, type GuildMember, type GuildTextBasedChannel, PermissionFlagsBits, type Role } from 'discord.js';
import { Context, On, type ContextOf } from 'necord';
import { Brackets, IsNull, LessThanOrEqual, Not, Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { deliveryEvents } from '../common/delivery-events';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { renderBirthdayCard } from './birthday-card';
import { MONTHS, dateText, daysUntil, greetedToday, localNow, validDate, validZone } from './birthday-dates';
import { Birthday, BirthdaySettings } from './entities/birthday.entities';

export const BD = 'bday';
export const DEFAULT_TEXT = '🎂 Happy birthday, {user}!';
export const MAX_XP_GIFT = 10_000;
/** Discord takes ten files per message. */
const PER_MESSAGE = 10;
const ROLE_MS = 24 * 3_600_000;
const SNOWFLAKE = /^\d{17,20}$/;
const monthYear = (d: Date | null): string => (d ? `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : '—');

@Injectable()
export class BirthdaysService {
  private readonly logger = new Logger(BirthdaysService.name);
  private running = false;

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly leveling: LevelingService,
    readonly premium: PremiumService,
    @InjectRepository(BirthdaySettings) private readonly settingsRepo: Repository<BirthdaySettings>,
    @InjectRepository(Birthday) readonly rows: Repository<Birthday>,
  ) {}

  // ── settings ─────────────────────────────────────────────

  async settings(guildId: string): Promise<BirthdaySettings> {
    return (
      (await this.settingsRepo.findOne({ where: { guildId } })) ??
      this.settingsRepo.create({ guildId, enabled: false, channelId: null, roleId: null, hour: 9, tz: 'UTC', text: null, xpGift: 0 })
    );
  }

  /** Why this role can't be given for a day; null = it can. */
  roleProblem(guild: Guild, role: Role): 'managed' | 'high' | 'power' | null {
    if (role.managed || role.id === guild.id) return 'managed';
    if (role.permissions.any([PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers])) return 'power';
    return role.editable ? null : 'high';
  }

  async save(guild: Guild, b: Record<string, unknown>): Promise<void> {
    const s = await this.settings(guild.id);
    const premium = await this.premium.isPremium(guild.id);
    if ('channelId' in b) {
      const id = typeof b.channelId === 'string' && SNOWFLAKE.test(b.channelId) ? b.channelId : null;
      s.channelId = id && guild.channels.cache.get(id)?.isTextBased() ? id : null;
    }
    if ('roleId' in b) {
      const role = typeof b.roleId === 'string' ? guild.roles.cache.get(b.roleId) : undefined;
      if (role) {
        const p = this.roleProblem(guild, role);
        if (p === 'power') throw new BadRequestException('This role can manage the server, so it is not given out for a birthday. Pick a decorative one.');
        if (p === 'managed') throw new BadRequestException('Discord does not let bots give this role. Pick another one.');
        if (p === 'high') throw new BadRequestException(`I can't give @${role.name}. In the server settings move the Level UP role above it.`);
      }
      s.roleId = role?.id ?? null;
    }
    if ('hour' in b) {
      const h = Math.round(Number(b.hour));
      if (Number.isFinite(h)) s.hour = Math.min(23, Math.max(0, h));
    }
    if ('tz' in b) {
      if (!validZone(b.tz)) throw new BadRequestException('Unknown time zone.');
      s.tz = b.tz;
    }
    if ('text' in b) {
      const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
      const own = text && text !== DEFAULT_TEXT ? text : null;
      if (own && own !== s.text && !premium) throw new HttpException(premiumRequired('Your own greeting is part of Premium.'), 403);
      s.text = own;
    }
    if ('xpGift' in b) {
      const xp = Math.min(MAX_XP_GIFT, Math.max(0, Math.round(Number(b.xpGift)) || 0));
      if (xp && xp !== s.xpGift && !premium) throw new HttpException(premiumRequired('XP as a birthday present is part of Premium.'), 403);
      s.xpGift = xp;
    }
    if (typeof b.enabled === 'boolean') s.enabled = b.enabled;
    if (s.enabled && !s.channelId) throw new BadRequestException('Pick a channel for the greetings.');
    await this.settingsRepo.save(s);
  }

  // ── members ──────────────────────────────────────────────

  async setDate(guildId: string, userId: string, day: number, month: number): Promise<string> {
    if (!validDate(day, month)) return 'There is no such date. Check the day and the month.';
    const s = await this.settings(guildId);
    if (!s.enabled) return 'Birthdays are turned off on this server.';
    await this.rows.upsert({ guildId, userId, day, month }, ['guildId', 'userId']);
    const row = await this.rows.findOne({ where: { guildId, userId } });
    const now = localNow(s.tz);
    const left = daysUntil(day, month, now);
    const nextYear = localNow(s.tz, new Date(Date.now() + left * 86_400_000)).year;
    let when = `The server will see a card in ${left} ${left === 1 ? 'day' : 'days'}.`;
    if (row?.greetedYear === nextYear) when = 'You were already greeted this year, so the next card comes next year.';
    else if (left === 0) when = "That's today! The card is on its way.";
    return `🎂 Saved: **${dateText(day, month)}**. ${when}\nYour year of birth is not asked or stored. Delete the date any time: \`/birthday remove\`.`;
  }

  async removeDate(guildId: string, userId: string): Promise<boolean> {
    const row = await this.rows.findOne({ where: { guildId, userId } });
    if (!row?.day) return false;
    if (row.roleId) await this.takeRole(row);
    if (row.greetedYear === null) await this.rows.delete({ guildId, userId });
    else await this.rows.update({ guildId, userId }, { day: null, month: null, roleId: null, roleUntil: null });
    return true;
  }

  async upcoming(guildId: string, limit: number): Promise<{ userId: string; day: number; month: number; days: number }[]> {
    const now = localNow((await this.settings(guildId)).tz);
    const rows = await this.rows.find({ where: { guildId, day: Not(IsNull()) } });
    return rows
      .map((r) => ({ userId: r.userId, day: r.day!, month: r.month!, days: daysUntil(r.day!, r.month!, now) }))
      .sort((a, b) => a.days - b.days)
      .slice(0, limit);
  }

  @On('guildMemberRemove')
  async onLeave(@Context() [m]: ContextOf<'guildMemberRemove'>): Promise<void> {
    await this.rows.delete({ guildId: m.guild.id, userId: m.id }).catch((e: Error) => this.logger.warn(`left ${m.guild.id}: ${e.message}`));
  }

  // ── the day itself ───────────────────────────────────────

  @Interval(5 * 60_000)
  async sweep(): Promise<void> {
    if (this.running || !this.client.isReady()) return;
    this.running = true;
    try {
      await this.takeRoles();
      for (const s of await this.settingsRepo.find({ where: { enabled: true } })) {
        const guild = this.client.guilds.cache.get(s.guildId);
        if (guild?.available && s.channelId) await this.greet(guild, s).catch((e: Error) => this.logger.warn(`birthdays in ${s.guildId}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`birthdays: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Null when the bot can greet there; otherwise what is missing. */
  channelProblem(guild: Guild, channelId: string | null): 'gone' | 'write' | 'files' | null {
    if (!channelId) return null;
    const ch = guild.channels.cache.get(channelId);
    const me = guild.members.me;
    if (!ch?.isTextBased() || !me) return 'gone';
    const p = ch.permissionsFor(me);
    if (!p?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return 'write';
    return p.has(PermissionFlagsBits.AttachFiles) ? null : 'files';
  }

  private writable(guild: Guild, channelId: string | null): GuildTextBasedChannel | null {
    const ch = channelId ? guild.channels.cache.get(channelId) : null;
    if (!ch?.isTextBased()) return null;
    const problem = this.channelProblem(guild, ch.id);
    if (!problem) return ch;
    // Nothing is marked as greeted, so the card comes the same day once this is fixed.
    if (problem === 'write') deliveryEvents.emit('failed', { guildId: guild.id, kind: 'birthdays', channelId: ch.id });
    return null;
  }

  async greet(guild: Guild, s: BirthdaySettings, at = new Date()): Promise<number> {
    const now = localNow(s.tz, at);
    if (now.hour < s.hour) return 0;
    const due = await this.rows
      .createQueryBuilder('b')
      .where('b.guild_id = :g', { g: guild.id })
      .andWhere('(b.greeted_year IS NULL OR b.greeted_year < :y)', { y: now.year })
      .andWhere(new Brackets((q) => greetedToday(now).forEach((d, i) => q.orWhere(`(b.day = :d${i} AND b.month = :m${i})`, { [`d${i}`]: d.day, [`m${i}`]: d.month }))))
      .orderBy('b.created_at')
      .take(100)
      .getMany();
    if (!due.length) return 0;
    const ch = this.writable(guild, s.channelId);
    if (!ch) return 0;

    const people: { row: Birthday; member: GuildMember }[] = [];
    for (const row of due) {
      const member = await guild.members.fetch(row.userId).catch((e: unknown) => {
        // Left while the bot was off: the date goes with them.
        if (e instanceof DiscordAPIError && e.code === 10007) void this.rows.delete({ guildId: guild.id, userId: row.userId });
        return null;
      });
      if (member) people.push({ row, member });
    }
    const premium = await this.premium.isPremium(guild.id);
    let sent = 0;
    for (let i = 0; i < people.length; i += PER_MESSAGE) {
      const group = people.slice(i, i + PER_MESSAGE);
      // Marked first: a crash in the middle must not greet the same people twice.
      const mark = (year: number | null) => Promise.all(group.map((p) => this.rows.update({ guildId: guild.id, userId: p.member.id }, { greetedYear: year ?? p.row.greetedYear })));
      await mark(now.year);
      try {
        const files: AttachmentBuilder[] = [];
        for (const p of group) files.push(await this.card(guild, p.member, p.row));
        await ch.send({ content: this.text(premium ? s.text : null, guild, group.map((p) => p.member.id)), files, allowedMentions: { users: group.map((p) => p.member.id), parse: [] } });
      } catch (e) {
        await mark(null);
        throw e;
      }
      sent += group.length;
      for (const p of group) await this.presents(guild, s, p.member, premium);
    }
    return sent;
  }

  text(own: string | null, guild: Guild, ids: string[]): string {
    const users = ids.map((id) => `<@${id}>`);
    const list = users.length > 1 ? `${users.slice(0, -1).join(', ')} and ${users[users.length - 1]}` : users[0];
    const body = (own || DEFAULT_TEXT).replaceAll('{server}', guild.name);
    return (body.includes('{user}') ? body.replaceAll('{user}', list) : `${list} ${body}`).slice(0, 2000);
  }

  private async style(guildId: string): Promise<{ style: RankCardStyle; levels: boolean }> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return { style: (s ?? DEFAULT_CARD_STYLE) as RankCardStyle, levels: !!s?.enabled };
  }

  private async card(guild: Guild, m: GuildMember, d: { day: number | null; month: number | null }): Promise<AttachmentBuilder> {
    const { style, levels } = await this.style(guild.id);
    const xp = levels ? await this.leveling.peekXp(guild.id, m.id).catch(() => null) : null;
    const rank = xp ? this.leveling.resolveTier(await this.leveling.peekTiers(guild.id), xp.level) : null;
    const date = d.day && d.month ? dateText(d.day, d.month) : '24 December';
    const png = await renderBirthdayCard(
      { name: m.displayName, avatarUrl: m.displayAvatarURL({ extension: 'png', size: 256 }), date, memberSince: monthYear(m.joinedAt), level: xp ? xp.level : null, rankName: rank?.name ?? null },
      style,
    );
    return new AttachmentBuilder(png, { name: `birthday-${m.id}.png`, description: `Happy birthday, ${m.displayName}!`.slice(0, 1000) });
  }

  private async presents(guild: Guild, s: BirthdaySettings, m: GuildMember, premium: boolean): Promise<void> {
    const role = s.roleId ? guild.roles.cache.get(s.roleId) : null;
    if (role && !m.roles.cache.has(role.id) && !this.roleProblem(guild, role)) {
      try {
        await m.roles.add(role, 'Birthday');
        await this.rows.update({ guildId: guild.id, userId: m.id }, { roleId: role.id, roleUntil: new Date(Date.now() + ROLE_MS) });
      } catch (e) {
        this.logger.warn(`birthday role in ${guild.id}: ${(e as Error).message}`);
      }
    }
    if (premium && s.xpGift > 0 && (await this.style(guild.id)).levels) {
      await this.leveling
        .awardXp(guild.id, m.id, s.xpGift, 'birthday_gift')
        .then((r) => this.leveling.handleLevelUp(guild, m, r))
        .catch((e: Error) => this.logger.warn(`birthday XP in ${guild.id}: ${e.message}`));
    }
  }

  private async takeRoles(): Promise<void> {
    for (const row of await this.rows.find({ where: { roleUntil: LessThanOrEqual(new Date()) }, take: 200 })) await this.takeRole(row);
  }

  private async takeRole(row: Birthday): Promise<void> {
    const guild = this.client.guilds.cache.get(row.guildId);
    if (guild && row.roleId) {
      const m = await guild.members.fetch(row.userId).catch(() => null);
      const ok = !m || !m.roles.cache.has(row.roleId) || (await m.roles.remove(row.roleId, 'Birthday is over').then(() => true).catch((e: Error) => {
        this.logger.warn(`birthday role off in ${row.guildId}: ${e.message}`);
        return false;
      }));
      // Give up after a week, so a role the bot lost access to is not retried forever.
      if (!ok && row.roleUntil && Date.now() - row.roleUntil.getTime() < 7 * 86_400_000) return;
    }
    await this.rows.update({ guildId: row.guildId, userId: row.userId }, { roleId: null, roleUntil: null });
  }

  // ── dashboard ────────────────────────────────────────────

  async preview(guild: Guild, userId: string): Promise<Buffer> {
    const m = (SNOWFLAKE.test(userId) && (await guild.members.fetch(userId).catch(() => null))) || guild.members.me;
    if (!m) throw new BadRequestException('Failed to render preview');
    const now = localNow((await this.settings(guild.id)).tz);
    return (await this.card(guild, m, now)).attachment as Buffer;
  }

  /** A message with a button, so members don't need to know the command. */
  async invite(guild: Guild): Promise<void> {
    const s = await this.settings(guild.id);
    if (!s.enabled) throw new BadRequestException('Turn birthdays on first.');
    const ch = this.writable(guild, s.channelId);
    if (!ch) throw new BadRequestException("I can't write or send pictures in this channel. Check my permissions there.");
    await ch.send({
      content: '🎂 **When is your birthday?**\nPress the button and tell me the day and the month, and the server will celebrate with you. The year is not asked, and you can delete the date any time.',
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${BD}/add`).setLabel('Add my birthday').setEmoji('🎂').setStyle(ButtonStyle.Primary))],
      allowedMentions: { parse: [] },
    });
  }
}
