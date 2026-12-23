import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  type ApplicationCommandOptionData,
  ApplicationCommandOptionType,
  type ChatInputApplicationCommandData,
  ButtonBuilder,
  ButtonStyle,
  type ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  type Guild,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
  type User,
} from 'discord.js';
import { CommandsService, Context, On, Once, type ContextOf } from 'necord';
import { DataSource, Repository } from 'typeorm';

import { SecurityBridge } from '../common/security-bridge.service';
import { PremiumService } from '../premium/premium.service';
import { GoalsEngine, goalValue } from '../goals/goals-engine.service';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { StreamSubscription } from '../twitch/entities/stream-subscription.entity';
import { AutoResponse, CcSettings, CustomCommand, type CcResponse } from './entities/custom-command.entities';

export const MAX_COMMANDS = 250;
export const MAX_SLASH = 100;
export const MAX_AUTORESPONSES = 100;
const CACHE_MS = 30_000;

type Src = { kind: 'prefix'; message: Message<true> } | { kind: 'slash'; i: ChatInputCommandInteraction };
interface Ctx {
  guild: Guild;
  member: GuildMember;
  channelName: string;
  target: User | null;
  args: string;
  count?: number;
}

const has = (texts: string[], v: string) => texts.some((t) => t.includes(v));
const pick = <T>(a: T[]): T => a[Math.floor(Math.random() * a.length)];
const hex = (v: string, d: number) => (/^#[0-9a-f]{6}$/i.test(v) ? parseInt(v.slice(1), 16) : d);
function fmtUptime(ms: number): string {
  const m = Math.max(1, Math.floor(ms / 60_000));
  const h = Math.floor(m / 60);
  return h ? `${h} h ${m % 60} min` : `${m} min`;
}
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does a message match an autoresponse trigger? */
export function matches(content: string, trigger: string, mode: AutoResponse['mode']): boolean {
  const c = content.toLowerCase().trim();
  const t = trigger.toLowerCase().trim();
  if (!t) return false;
  if (mode === 'exact') return c === t;
  if (mode === 'starts') return c.startsWith(t);
  if (mode === 'word') return new RegExp(`(^|[^\\p{L}\\p{N}_])${escRe(t)}($|[^\\p{L}\\p{N}_])`, 'u').test(c);
  return c.includes(t);
}

@Injectable()
export class CustomCommandsService implements OnModuleInit {
  private readonly logger = new Logger(CustomCommandsService.name);
  private readonly settingsCache = new Map<string, { v: CcSettings; at: number }>();
  private readonly cmdCache = new Map<string, { list: CustomCommand[]; at: number }>();
  private readonly arCache = new Map<string, { list: AutoResponse[]; at: number }>();
  private readonly cooldowns = new Map<string, number>();
  private readonly streamInfo = new Map<string, { title: string; game: string }>();
  private readonly syncLocks = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly bridge: SecurityBridge,
    private readonly necord: CommandsService,
    private readonly goals: GoalsEngine,
    private readonly ds: DataSource,
    @InjectRepository(CcSettings) readonly settingsRepo: Repository<CcSettings>,
    @InjectRepository(CustomCommand) readonly cmdRepo: Repository<CustomCommand>,
    @InjectRepository(AutoResponse) readonly arRepo: Repository<AutoResponse>,
    private readonly premium: PremiumService,
    @InjectRepository(UserXp) private readonly xpRepo: Repository<UserXp>,
    @InjectRepository(StreamSubscription) private readonly streamRepo: Repository<StreamSubscription>,
  ) {}

  onModuleInit(): void {
    this.bridge.streamListeners.push({
      online: async (guildId, _sub, _streamer, info) => {
        this.streamInfo.set(guildId, { title: info?.title ?? '', game: info?.game ?? '' });
      },
      offline: async (guildId) => {
        this.streamInfo.delete(guildId);
      },
    });
  }

  // ── settings & caches ────────────────────────────────────

  async getSettings(guildId: string): Promise<CcSettings> {
    const c = this.settingsCache.get(guildId);
    if (c && Date.now() - c.at < CACHE_MS) return c.v;
    const v = (await this.settingsRepo.findOne({ where: { guildId } })) ?? this.settingsRepo.create({ guildId, enabled: false, prefix: '!', helpList: true, errors: 'explain', logChannelId: null, helpCommandId: null });
    this.settingsCache.set(guildId, { v, at: Date.now() });
    return v;
  }
  async updateSettings(guildId: string, p: Partial<CcSettings>): Promise<CcSettings> {
    const cur = await this.getSettings(guildId);
    const next = await this.settingsRepo.save({ ...cur, ...p, guildId });
    this.settingsCache.set(guildId, { v: next, at: Date.now() });
    return next;
  }
  async commands(guildId: string): Promise<CustomCommand[]> {
    const c = this.cmdCache.get(guildId);
    if (c && Date.now() - c.at < CACHE_MS) return c.list;
    const list = await this.cmdRepo.find({ where: { guildId }, order: { name: 'ASC' } });
    this.cmdCache.set(guildId, { list, at: Date.now() });
    return list;
  }
  async autoresponses(guildId: string): Promise<AutoResponse[]> {
    const c = this.arCache.get(guildId);
    if (c && Date.now() - c.at < CACHE_MS) return c.list;
    const list = await this.arRepo.find({ where: { guildId }, order: { createdAt: 'ASC' } });
    this.arCache.set(guildId, { list, at: Date.now() });
    return list;
  }
  invalidate(guildId: string) {
    this.cmdCache.delete(guildId);
    this.arCache.delete(guildId);
  }

  /** Names the bot already uses for its own slash commands (a guild command with the same name would collide). */
  reservedNames(): Set<string> {
    const names = new Set<string>(['commands']);
    try {
      for (const c of this.necord.getCommands()) names.add(String((c as { getName?: () => string }).getName?.() ?? (c.toJSON() as { name: string }).name).toLowerCase());
    } catch {
      /* necord not ready — the fixed list is still applied */
    }
    return names;
  }

  // ── stream & variables ───────────────────────────────────

  private async liveSub(guildId: string): Promise<StreamSubscription | null> {
    return this.streamRepo.findOne({ where: { guildId, enabled: true, isLive: true } }).catch(() => null);
  }
  private async anySub(guildId: string): Promise<StreamSubscription | null> {
    return (await this.liveSub(guildId)) ?? (await this.streamRepo.findOne({ where: { guildId, enabled: true } }).catch(() => null));
  }
  async isLive(guildId: string): Promise<boolean> {
    return !!(await this.liveSub(guildId));
  }

  /** Replaces variables. Only what the text actually uses is looked up. */
  async render(texts: string[], ctx: Ctx): Promise<string[]> {
    const g = ctx.guild;
    const v: Record<string, string> = {
      '{user}': `<@${ctx.member.id}>`,
      '{user.name}': ctx.member.displayName,
      '{user.id}': ctx.member.id,
      '{target}': ctx.target ? `<@${ctx.target.id}>` : 'everyone',
      '{target.name}': ctx.target ? ctx.target.username : 'everyone',
      '{args}': ctx.args || '…',
      '{server}': g.name,
      '{members}': String(g.memberCount ?? 0),
      '{channel}': ctx.channelName ? `#${ctx.channelName}` : '',
      '{count}': String(ctx.count ?? 0),
    };
    if (has(texts, '{level}') || has(texts, '{xp}') || has(texts, '{rank}')) {
      const xp = await this.xpRepo.findOne({ where: { serverId: g.id, discordId: ctx.member.id } }).catch(() => null);
      v['{level}'] = String(xp?.level ?? 0);
      v['{xp}'] = Number(xp?.totalXp ?? 0).toLocaleString('en-US');
      if (has(texts, '{rank}')) {
        const above = xp ? await this.xpRepo.createQueryBuilder('x').where('x.server_id = :g AND x.total_xp > :t', { g: g.id, t: xp.totalXp }).getCount().catch(() => 0) : null;
        v['{rank}'] = above === null ? '—' : `#${above + 1}`;
      }
    }
    if (['{uptime}', '{stream.', '{twitch}', '{streamer}'].some((x) => has(texts, x))) {
      const sub = await this.anySub(g.id);
      const info = this.streamInfo.get(g.id);
      v['{streamer}'] = sub?.platformUsername ?? g.name;
      v['{twitch}'] = sub && sub.platform === 'twitch' ? `https://twitch.tv/${sub.platformUsername}` : '';
      v['{uptime}'] = sub?.isLive && sub.currentStreamStartedAt ? fmtUptime(Date.now() - sub.currentStreamStartedAt.getTime()) : 'offline';
      v['{stream.title}'] = (sub?.isLive && info?.title) || '';
      v['{stream.game}'] = (sub?.isLive && info?.game) || 'something fun';
    }
    if (has(texts, '{goal}')) {
      const [goal] = await this.goals.active(g.id).catch(() => []);
      if (goal) {
        const c = await this.goals.counters(g).catch(() => null);
        v['{goal}'] = c ? `${goal.name}: ${goalValue(goal, c).toLocaleString('en-US')} / ${Number(goal.target).toLocaleString('en-US')}` : goal.name;
      } else v['{goal}'] = 'no active goal';
    }
    return texts.map((t) =>
      t
        .replace(/\{random:([^}]{1,500})\}/g, (_, x: string) => pick(x.split('|')).trim())
        .replace(/\{[a-z.]+\}/g, (k) => v[k] ?? k)
        .slice(0, 4000),
    );
  }

  // ── running a command ────────────────────────────────────

  /** Why this member can't use it now (null = allowed). Cooldown is checked separately. */
  async blocked(cmd: CustomCommand, member: GuildMember, channelId: string): Promise<string | null> {
    if (member.permissions.has(PermissionFlagsBits.Administrator) || member.id === member.guild.ownerId) return null;
    const c = cmd.cond;
    if (c.channelIds.length && !c.channelIds.includes(channelId)) return `💬 This command works in ${c.channelIds.slice(0, 3).map((x) => `<#${x}>`).join(', ')}.`;
    if (c.blockRoleIds.some((r) => member.roles.cache.has(r))) return "🔒 You can't use this command.";
    if (c.roleIds.length && !c.roleIds.some((r) => member.roles.cache.has(r))) return `🔒 This command is for ${c.roleIds.slice(0, 3).map((r) => `<@&${r}>`).join(', ')}.`;
    if (c.level > 0) {
      const xp = await this.xpRepo.findOne({ where: { serverId: member.guild.id, discordId: member.id } }).catch(() => null);
      const lvl = xp?.level ?? 0;
      if (lvl < c.level) return `🔒 **${cmd.name}** unlocks at **level ${c.level}** — you're level ${lvl}. Keep chatting!`;
    }
    return null;
  }

  private cooldownLeft(cmd: CustomCommand, userId: string, bypass: boolean): number {
    if (bypass) return 0;
    const now = Date.now();
    const u = this.cooldowns.get(`${cmd.id}:u:${userId}`) ?? 0;
    const s = this.cooldowns.get(`${cmd.id}:s`) ?? 0;
    return Math.max(0, Math.ceil((Math.max(u, s) - now) / 1000));
  }
  private setCooldown(cmd: CustomCommand, userId: string) {
    const now = Date.now();
    if (cmd.cooldownUser) this.cooldowns.set(`${cmd.id}:u:${userId}`, now + cmd.cooldownUser * 1000);
    if (cmd.cooldownServer) this.cooldowns.set(`${cmd.id}:s`, now + cmd.cooldownServer * 1000);
    if (this.cooldowns.size > 20_000) for (const [k, t] of this.cooldowns) if (t < now) this.cooldowns.delete(k);
  }

  private async count(cmd: CustomCommand): Promise<number> {
    try {
      const r = await this.ds.query(`UPDATE custom_commands SET counter = counter + 1, uses = uses + 1, last_used_at = now() WHERE id = $1 RETURNING counter`, [cmd.id]);
      await this.ds.query(
        `INSERT INTO cc_usage_daily (command_id, day, guild_id, n) VALUES ($1, CURRENT_DATE, $2, 1) ON CONFLICT (command_id, day) DO UPDATE SET n = cc_usage_daily.n + 1`,
        [cmd.id, cmd.guildId],
      );
      const rows = (Array.isArray(r[0]) ? r[0] : r) as { counter: number }[];
      const n = Number(rows[0]?.counter ?? cmd.counter + 1);
      cmd.counter = n;
      cmd.uses += 1;
      return n;
    } catch (e) {
      this.logger.warn(`usage count failed: ${(e as Error).message}`);
      return cmd.counter + 1;
    }
  }

  private payload(cmd: CustomCommand, r: CcResponse, text: string, title: string, member: GuildMember, target: User | null) {
    const mentions = { parse: [] as never[], users: [member.id, ...(target ? [target.id] : [])], repliedUser: false };
    const btns = cmd.buttons.filter((b) => /^https?:\/\//.test(b.url) && b.label.trim()).slice(0, 5);
    const components = btns.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(btns.map((b) => new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(b.label.slice(0, 80)).setURL(b.url)))] : [];
    if (r.type === 'embed') {
      const e = new EmbedBuilder().setColor(hex(r.color, 0xb4a6ff));
      if (title) e.setTitle(title.slice(0, 256));
      if (text) e.setDescription(text.slice(0, 4000));
      if (r.imageUrl && /^https?:\/\//.test(r.imageUrl)) e.setImage(r.imageUrl);
      if (!title && !text && !r.imageUrl) e.setDescription('…');
      return { embeds: [e], components, allowedMentions: mentions };
    }
    return { content: (text || '…').slice(0, 2000), components, allowedMentions: mentions };
  }

  /** Tell the member why it didn't run. Slash: only they see it. Prefix: a short reply that removes itself. */
  private async refuse(src: Src, text: string, silent: boolean) {
    if (src.kind === 'slash') {
      await src.i.reply({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => null);
      return;
    }
    if (silent) return;
    const m = await src.message.reply({ content: text, allowedMentions: { parse: [], repliedUser: false } }).catch(() => null);
    if (m) setTimeout(() => void m.delete().catch(() => null), 8000);
  }

  async run(cmd: CustomCommand, member: GuildMember, src: Src, args: string, target: User | null): Promise<void> {
    const guild = member.guild;
    const s = await this.getSettings(guild.id);
    const silent = s.errors === 'silent';
    const channel = src.kind === 'slash' ? src.i.channel : src.message.channel;
    const channelId = channel?.id ?? '';
    const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);

    const why = await this.blocked(cmd, member, channelId);
    if (why) return this.refuse(src, why, silent);
    const wait = this.cooldownLeft(cmd, member.id, isAdmin);
    if (wait) return this.refuse(src, `⏳ Slow down — you can use **${cmd.name}** again in **${wait} s**.`, silent);
    if (cmd.cond.live !== 'any') {
      const live = await this.isLive(guild.id);
      if ((cmd.cond.live === 'live') !== live) {
        const [t] = await this.render([cmd.cond.otherText || (live ? '🔴 This command works only when the stream is offline.' : '😴 This command works only during the stream.')], {
          guild,
          member,
          channelName: channel && 'name' in channel ? String(channel.name) : '',
          target,
          args,
        });
        return this.refuse(src, t, false);
      }
    }

    this.setCooldown(cmd, member.id);
    const n = await this.count(cmd);
    const r = cmd.responses.length ? pick(cmd.responses) : { type: 'text' as const, text: '…', title: '', color: '#b4a6ff', imageUrl: null };
    const [text, title] = await this.render([r.text, r.title], { guild, member, channelName: channel && 'name' in channel ? String(channel.name) : '', target, args, count: n });
    const body = this.payload(cmd, r, text, title, member, target);

    // role action first, so the reply can't lie about it silently
    await this.roleAction(cmd, member);

    let botMsg: Message | null = null;
    if (src.kind === 'slash') {
      const i = src.i;
      if (cmd.where === 'dm') {
        const ok = await member.send(body).then(() => true).catch(() => false);
        await i.reply({ ...(ok ? { content: '📬 Sent to your DMs.' } : body), flags: MessageFlags.Ephemeral }).catch(() => null);
      } else if (cmd.where === 'only') {
        await i.reply({ ...body, flags: MessageFlags.Ephemeral }).catch(() => null);
      } else {
        const res = await i.reply({ ...body, withResponse: true }).catch(() => null);
        botMsg = (res?.resource?.message as Message | undefined) ?? null;
      }
    } else {
      const m = src.message;
      if (cmd.where === 'dm' || cmd.where === 'only') {
        const ok = await member.send(body).then(() => true).catch(() => false);
        if (ok) await m.react('📬').catch(() => null);
        else botMsg = await m.reply(body).catch(() => null);
      } else if (cmd.where === 'reply') botMsg = await m.reply(body).catch(() => null);
      else if (m.channel.isSendable()) botMsg = await m.channel.send(body).catch(() => null);
      if (cmd.action.react) await m.react(cmd.action.react).catch(() => null);
      if (cmd.action.deleteTrigger) await m.delete().catch(() => null);
    }
    if (src.kind === 'slash' && cmd.action.react && botMsg) await botMsg.react(cmd.action.react).catch(() => null);
  }

  private async roleAction(cmd: CustomCommand, member: GuildMember) {
    const a = cmd.action;
    if (!a.roleId) return;
    if (!(await this.premium.isPremium(member.guild.id))) return; // role actions are Premium; the rule stays saved
    const role = member.guild.roles.cache.get(a.roleId);
    if (!role || !role.editable || role.managed) {
      this.logger.warn(`cc ${cmd.name}: role ${a.roleId} missing or above the bot in ${member.guild.id}`);
      return;
    }
    const hasRole = member.roles.cache.has(role.id);
    const give = a.roleMode === 'give' || (a.roleMode === 'toggle' && !hasRole);
    if (give && !hasRole) await member.roles.add(role, `Custom command ${cmd.name}`).catch(() => null);
    if (!give && hasRole) await member.roles.remove(role, `Custom command ${cmd.name}`).catch(() => null);
  }

  // ── listeners ────────────────────────────────────────────

  @On('messageCreate')
  async onMessage(@Context() [message]: ContextOf<'messageCreate'>) {
    try {
      if (!message.inGuild() || message.author.bot || message.webhookId || !message.member) return;
      const s = await this.getSettings(message.guildId);
      if (!s.enabled) return;
      const content = message.content ?? '';
      if (s.prefix && content.startsWith(s.prefix)) {
        const rest = content.slice(s.prefix.length);
        const name = rest.split(/\s+/)[0]?.toLowerCase() ?? '';
        if (!name) return;
        const cmd = (await this.commands(message.guildId)).find((c) => c.enabled && c.prefix && (c.name === name || c.aliases.includes(name)));
        if (cmd) {
          const target = message.mentions.users.find((u) => u.id !== message.author.id && !u.bot) ?? null;
          await this.run(cmd, message.member, { kind: 'prefix', message }, rest.slice(name.length).trim().slice(0, 500), target);
          return;
        }
      }
      await this.autorespond(message);
    } catch (e) {
      this.logger.warn(`cc message handler: ${(e as Error).message}`);
    }
  }

  async autorespond(message: Message<true>): Promise<boolean> {
    const list = (await this.autoresponses(message.guildId)).filter((a) => a.enabled);
    if (!list.length || !message.content) return false;
    const staff = message.member?.permissions.has(PermissionFlagsBits.ManageMessages) ?? false;
    for (const a of list) {
      if (a.ignoreStaff && staff) continue;
      if (a.channelIds.length && !a.channelIds.includes(message.channelId)) continue;
      if (!matches(message.content, a.trigger, a.mode)) continue;
      const key = `ar:${a.id}:${message.channelId}`;
      if ((this.cooldowns.get(key) ?? 0) > Date.now()) return false;
      this.cooldowns.set(key, Date.now() + Math.max(0, a.cooldown) * 1000);
      void this.ds.query(`UPDATE cc_autoresponses SET uses = uses + 1 WHERE id = $1`, [a.id]).catch(() => null);
      if (a.react) await message.react(a.react).catch(() => null);
      if (a.response.trim() && message.member) {
        const [t] = await this.render([a.response], { guild: message.guild, member: message.member, channelName: 'name' in message.channel ? String(message.channel.name) : '', target: null, args: '' });
        await message.reply({ content: t.slice(0, 2000), allowedMentions: { parse: [], users: [message.author.id], repliedUser: false } }).catch(() => null);
      }
      return true; // one autoresponse per message
    }
    return false;
  }

  @On('interactionCreate')
  async onInteraction(@Context() [i]: ContextOf<'interactionCreate'>) {
    try {
      if (!i.isChatInputCommand() || !i.inCachedGuild() || !i.commandGuildId) return;
      const st = await this.getSettings(i.guildId);
      if (st.helpCommandId && i.commandId === st.helpCommandId) return void (await this.helpList(i));
      const cmd = (await this.commands(i.guildId)).find((c) => c.discordCommandId === i.commandId);
      if (!cmd) return;
      const s = await this.getSettings(i.guildId);
      if (!s.enabled || !cmd.enabled) {
        await i.reply({ content: 'This command is turned off.', flags: MessageFlags.Ephemeral }).catch(() => null);
        return;
      }
      const target = i.options.getUser('member');
      await this.run(cmd, i.member, { kind: 'slash', i }, (i.options.getString('text') ?? '').slice(0, 500), target && !target.bot ? target : null);
    } catch (e) {
      this.logger.warn(`cc interaction: ${(e as Error).message}`);
    }
  }

  /** /commands — the server's commands this member can use (only they see the list). */
  async helpList(i: ChatInputCommandInteraction<'cached'>) {
    const s = await this.getSettings(i.guildId);
    const all = s.enabled ? (await this.commands(i.guildId)).filter((c) => c.enabled && (c.slash || c.prefix)) : [];
    const lines: string[] = [];
    for (const c of all) {
      if (await this.blocked(c, i.member, i.channelId)) continue;
      const how = [c.slash && c.discordCommandId && `</${c.name}:${c.discordCommandId}>`, c.prefix && `\`${s.prefix}${c.name}\``].filter(Boolean).join(' · ');
      if (how) lines.push(`${how}${c.description ? ` — ${c.description}` : ''}`);
    }
    if (!lines.length) return void (await i.reply({ content: 'This server has no custom commands for you yet.', flags: MessageFlags.Ephemeral }).catch(() => null));
    const e = new EmbedBuilder().setColor(0xb4a6ff).setTitle(`🧩 Commands on ${i.guild.name}`).setDescription(lines.join('\n').slice(0, 4000));
    await i.reply({ embeds: [e], flags: MessageFlags.Ephemeral }).catch(() => null);
  }

  @Once('clientReady')
  onReady() {
    // necord registers the bot's own commands on start; resync ours after it is done.
    setTimeout(() => void this.syncAll(), 20_000);
  }

  async syncAll() {
    const rows = await this.settingsRepo.find({ where: { enabled: true } }).catch(() => [] as CcSettings[]);
    for (const r of rows) await this.syncGuild(r.guildId).catch((e) => this.logger.warn(`sync ${r.guildId}: ${(e as Error).message}`));
  }

  // ── guild slash commands ─────────────────────────────────

  slashData(cmd: CustomCommand) {
    const texts = cmd.responses.flatMap((r) => [r.text, r.title]);
    const options: ApplicationCommandOptionData[] = [];
    if (has(texts, '{target')) options.push({ type: ApplicationCommandOptionType.User, name: 'member', description: 'Who is it for?', required: false });
    if (has(texts, '{args}')) options.push({ type: ApplicationCommandOptionType.String, name: 'text', description: 'Your text', required: false, maxLength: 500 });
    const data: ChatInputApplicationCommandData = { name: cmd.name, description: (cmd.description || 'Custom command').slice(0, 100), options, dmPermission: false };
    return data;
  }

  /**
   * Makes the server's slash commands match the saved ones.
   * Only commands whose id we saved are ever edited or deleted — nothing else on the server is touched.
   */
  syncGuild(guildId: string): Promise<{ ok: boolean; error?: string }> {
    const prev = this.syncLocks.get(guildId) ?? Promise.resolve();
    const next = prev.then(() => this.syncGuildNow(guildId)).catch((e: Error) => ({ ok: false, error: e.message }));
    this.syncLocks.set(guildId, next);
    return next;
  }

  private async syncGuildNow(guildId: string): Promise<{ ok: boolean; error?: string }> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return { ok: false, error: 'The bot is not on this server.' };
    const s = await this.getSettings(guildId);
    const cmds = await this.cmdRepo.find({ where: { guildId } });
    const existing = await guild.commands.fetch().catch(() => null);
    if (!existing) return { ok: false, error: 'Discord did not return the server commands. Try again in a minute.' };
    const reserved = this.reservedNames();
    let error: string | undefined;
    for (const c of cmds) {
      const want = s.enabled && c.enabled && c.slash && !reserved.has(c.name);
      const mine = c.discordCommandId ? existing.get(c.discordCommandId) : undefined;
      try {
        if (want) {
          const data = this.slashData(c);
          if (mine) {
            const same = mine.name === data.name && mine.description === data.description && JSON.stringify(mine.options.map((o) => o.name)) === JSON.stringify((data.options ?? []).map((o) => o.name));
            if (!same) await guild.commands.edit(mine.id, data);
          } else {
            const clash = existing.find((x) => x.name === c.name);
            if (clash) {
              error = `/${c.name} already exists on this server (made by another app).`;
              continue;
            }
            const made = await guild.commands.create(data);
            await this.cmdRepo.update({ id: c.id }, { discordCommandId: made.id });
          }
        } else if (mine) {
          await guild.commands.delete(mine.id);
          await this.cmdRepo.update({ id: c.id }, { discordCommandId: null });
        } else if (c.discordCommandId) {
          await this.cmdRepo.update({ id: c.id }, { discordCommandId: null });
        }
      } catch (e) {
        error = `/${c.name}: ${(e as Error).message}`;
        this.logger.warn(`slash sync ${guildId} ${c.name}: ${(e as Error).message}`);
      }
    }
    // /commands: exists only while the module is on and the list is turned on.
    try {
      const wantHelp = s.enabled && s.helpList && cmds.some((c) => c.enabled);
      const mineHelp = s.helpCommandId ? existing.get(s.helpCommandId) : undefined;
      if (wantHelp && !mineHelp && !existing.find((x) => x.name === 'commands')) {
        const made = await guild.commands.create({ name: 'commands', description: "This server's own commands", dmPermission: false });
        await this.updateSettings(guildId, { helpCommandId: made.id });
      } else if (!wantHelp && mineHelp) {
        await guild.commands.delete(mineHelp.id);
        await this.updateSettings(guildId, { helpCommandId: null });
      } else if (!mineHelp && s.helpCommandId) await this.updateSettings(guildId, { helpCommandId: null });
    } catch (e) {
      this.logger.warn(`help sync ${guildId}: ${(e as Error).message}`);
    }
    this.cmdCache.delete(guildId);
    return { ok: !error, error };
  }

  async removeSlash(guildId: string, discordCommandId: string | null) {
    if (!discordCommandId) return;
    const guild = this.client.guilds.cache.get(guildId);
    await guild?.commands.delete(discordCommandId).catch(() => null);
  }

  async log(guildId: string, text: string) {
    const s = await this.getSettings(guildId);
    if (!s.logChannelId) return;
    const ch = this.client.guilds.cache.get(guildId)?.channels.cache.get(s.logChannelId);
    if (ch?.isSendable()) await ch.send({ content: text.slice(0, 2000), allowedMentions: { parse: [] } }).catch(() => null);
  }
}
