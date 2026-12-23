import { BadRequestException, Body, Controller, Delete, Get, Inject, NotFoundException, Param, Post, Put, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { Client, type Guild } from 'discord.js';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { CC_PRESETS, presetToRow } from './custom-commands.presets';
import { CustomCommandsService, MAX_AUTORESPONSES, MAX_COMMANDS, MAX_SLASH } from './custom-commands.service';
import { premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { DEFAULT_ACTION, DEFAULT_COND, type ArMode, type CcResponse, type CcSettings, type CcWhere, type CustomCommand } from './entities/custom-command.entities';

const SNOWFLAKE = /^\d{17,20}$/;
const NAME = /^[a-z0-9_-]{1,32}$/;
const idOrNull = (v: unknown) => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);
const ids = (v: unknown, max = 25) => (Array.isArray(v) ? [...new Set(v.map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, max) : []);
const int = (v: unknown, min: number, max: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.slice(0, max) : d);
const color = (v: unknown) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v) : '#b4a6ff');
const httpUrl = (v: unknown) => {
  const s = str(v, 500).trim();
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : null;
};

/** Cleans a command coming from the dashboard (throws a readable error if it can't be saved). */
export function cleanCommand(b: Record<string, unknown>, reserved: Set<string>) {
  const name = str(b.name, 40).trim().toLowerCase();
  if (!NAME.test(name)) throw new BadRequestException('Command name: 1–32 lowercase letters, numbers, - or _.');
  if (reserved.has(name)) throw new BadRequestException(`"${name}" is already a Level UP command — pick another name.`);
  const aliases = Array.isArray(b.aliases) ? [...new Set(b.aliases.map((a) => String(a).trim().toLowerCase()).filter((a) => NAME.test(a) && a !== name))].slice(0, 5) : [];
  const responses: CcResponse[] = (Array.isArray(b.responses) ? (b.responses as Record<string, unknown>[]) : [])
    .slice(0, 10)
    .map((r) => ({
      type: r?.type === 'embed' ? 'embed' : 'text',
      text: str(r?.text, r?.type === 'embed' ? 4000 : 2000),
      title: str(r?.title, 256),
      color: color(r?.color),
      imageUrl: httpUrl(r?.imageUrl),
    }))
    .filter((r) => r.text.trim() || r.title.trim() || r.imageUrl) as CcResponse[];
  if (!responses.length) throw new BadRequestException('Write what the bot should answer.');
  const slash = b.slash !== false;
  const prefix = b.prefix !== false;
  if (!slash && !prefix) throw new BadRequestException('Turn on the slash command, the prefix command, or both.');
  const a = (b.action ?? {}) as Record<string, unknown>;
  const c = (b.cond ?? {}) as Record<string, unknown>;
  const where: CcWhere = (['channel', 'reply', 'dm', 'only'] as const).includes(b.where as CcWhere) ? (b.where as CcWhere) : 'channel';
  return {
    name,
    aliases,
    description: str(b.description, 100).trim(),
    enabled: b.enabled !== false,
    slash,
    prefix,
    responses,
    buttons: (Array.isArray(b.buttons) ? (b.buttons as Record<string, unknown>[]) : [])
      .map((x) => ({ label: str(x?.label, 80).trim(), url: httpUrl(x?.url) ?? '' }))
      .filter((x) => x.label && x.url)
      .slice(0, 5),
    where,
    action: {
      ...DEFAULT_ACTION,
      roleId: idOrNull(a.roleId),
      roleMode: (['give', 'remove', 'toggle'] as const).includes(a.roleMode as 'give') ? (a.roleMode as 'give') : 'give',
      deleteTrigger: !!a.deleteTrigger,
      react: str(a.react, 64).trim(),
    },
    cond: {
      ...DEFAULT_COND,
      roleIds: ids(c.roleIds),
      blockRoleIds: ids(c.blockRoleIds),
      channelIds: ids(c.channelIds),
      level: int(c.level, 0, 500, 0),
      live: (['any', 'live', 'off'] as const).includes(c.live as 'any') ? (c.live as 'any') : 'any',
      otherText: str(c.otherText, 500),
    },
    cooldownUser: int(b.cooldownUser, 0, 86_400, 0),
    cooldownServer: int(b.cooldownServer, 0, 86_400, 0),
  };
}

export function cleanAutoresponse(b: Record<string, unknown>) {
  const trigger = str(b.trigger, 100).trim();
  if (!trigger) throw new BadRequestException('Write the word or phrase to react to.');
  const response = str(b.response, 1000);
  const react = str(b.react, 64).trim();
  if (!response.trim() && !react) throw new BadRequestException('Add a reply or a reaction.');
  return {
    trigger,
    mode: (['contains', 'word', 'exact', 'starts'] as const).includes(b.mode as ArMode) ? (b.mode as ArMode) : 'contains',
    response,
    react,
    channelIds: ids(b.channelIds),
    cooldown: int(b.cooldown, 0, 86_400, 30),
    ignoreStaff: b.ignoreStaff !== false,
    enabled: b.enabled !== false,
  };
}

@Controller('api/guilds/:guildId/custom-commands')
@UseGuards(SessionGuard, CustomerGuard)
export class CustomCommandsController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly cc: CustomCommandsService,
    private readonly guilds: GuildsService,
    private readonly premium: PremiumService,
  ) {}

  /** Free: 10 commands / 10 slash / 10 autoresponses; Premium: the module maximums. */
  private async planLimits(guildId: string) {
    const l = await this.premium.limits(guildId);
    return {
      commands: Math.min(MAX_COMMANDS, l.customCommands),
      slash: Math.min(MAX_SLASH, l.customSlash),
      autoresponses: Math.min(MAX_AUTORESPONSES, l.autoresponses),
    };
  }

  private async guild(guildId: string, req: Request): Promise<{ guild: Guild; user: SessionUser }> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return { guild, user };
  }

  private async checkNames(guildId: string, row: { name: string; aliases: string[] }, selfId: string | null) {
    const others = (await this.cc.cmdRepo.find({ where: { guildId } })).filter((c) => c.id !== selfId);
    const taken = new Set(others.flatMap((c) => [c.name, ...c.aliases]));
    for (const n of [row.name, ...row.aliases]) if (taken.has(n)) throw new BadRequestException(`"${n}" is already used by another command.`);
  }

  @Get()
  async all(@Param('guildId') guildId: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const [settings, commands, autoresponses, usage] = await Promise.all([
      this.cc.getSettings(guildId),
      this.cc.cmdRepo.find({ where: { guildId }, order: { name: 'ASC' } }),
      this.cc.arRepo.find({ where: { guildId }, order: { createdAt: 'ASC' } }),
      this.cc.cmdRepo.manager
        .query(
          `SELECT command_id AS id, SUM(n) FILTER (WHERE day > CURRENT_DATE - 30)::int AS n30, SUM(n) FILTER (WHERE day <= CURRENT_DATE - 30)::int AS prev30
           FROM cc_usage_daily WHERE guild_id = $1 AND day > CURRENT_DATE - 60 GROUP BY command_id`,
          [guildId],
        )
        .catch(() => [] as { id: string; n30: number | null; prev30: number | null }[]),
    ]);
    const u = new Map<string, { n30: number; prev30: number }>((usage as { id: string; n30: number | null; prev30: number | null }[]).map((r) => [r.id, { n30: r.n30 ?? 0, prev30: r.prev30 ?? 0 }]));
    return {
      settings,
      commands: commands.map((c) => ({ ...c, uses30: u.get(c.id)?.n30 ?? 0 })),
      autoresponses,
      stats: {
        uses30: [...u.values()].reduce((s, x) => s + x.n30, 0),
        prev30: [...u.values()].reduce((s, x) => s + x.prev30, 0),
      },
      presets: Object.fromEntries(Object.entries(CC_PRESETS).map(([k, v]) => [k, v.map((p) => p.name)])),
      reserved: [...this.cc.reservedNames()].sort(),
      /** Roles the bot can't give or take (above its own role, or managed by an integration). */
      lockedRoleIds: [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && (!r.editable || r.managed)).map((r) => r.id),
      premium: await this.premium.isPremium(guild.id),
      limits: await this.planLimits(guild.id),
    };
  }

  @Put('settings')
  async putSettings(@Param('guildId') guildId: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const p: Partial<CcSettings> = {};
    if ('enabled' in b) p.enabled = !!b.enabled;
    if ('prefix' in b) {
      const v = str(b.prefix, 3).trim();
      if (!v || /[\s@#`*_~|<>]/.test(v)) throw new BadRequestException('Prefix: 1–3 characters, no spaces or Discord formatting.');
      p.prefix = v;
    }
    if ('helpList' in b) p.helpList = !!b.helpList;
    if ('errors' in b) p.errors = b.errors === 'silent' ? 'silent' : 'explain';
    if ('logChannelId' in b) p.logChannelId = idOrNull(b.logChannelId);
    const before = await this.cc.getSettings(guildId);
    const s = await this.cc.updateSettings(guildId, p);
    let sync: { ok: boolean; error?: string } = { ok: true };
    if (before.enabled !== s.enabled || before.helpList !== s.helpList) sync = await this.cc.syncGuild(guildId);
    return { settings: await this.cc.getSettings(guildId), sync };
  }

  @Put('commands/:id')
  async saveCommand(@Param('guildId') guildId: string, @Param('id') id: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    const { user } = await this.guild(guildId, req);
    const existing = id === 'new' ? null : await this.cc.cmdRepo.findOne({ where: { id, guildId } });
    if (id !== 'new' && !existing) throw new NotFoundException('Command not found');
    const row = cleanCommand(b, this.cc.reservedNames());
    await this.checkNames(guildId, row, existing?.id ?? null);
    const premium = await this.premium.isPremium(guildId);
    const lim = await this.planLimits(guildId);
    // Role actions are Premium; a command that already had one keeps it.
    if (!premium && row.action.roleId && !existing?.action.roleId) {
      throw new BadRequestException(premiumRequired('Giving and taking roles with a command is part of Premium.'));
    }
    if (!existing) {
      const all = await this.cc.cmdRepo.find({ where: { guildId } });
      if (all.length >= lim.commands) {
        throw new BadRequestException(
          premium
            ? `A server can have up to ${lim.commands} commands.`
            : premiumRequired(`The free plan includes ${lim.commands} commands. Premium allows up to ${MAX_COMMANDS}.`, { limit: lim.commands }),
        );
      }
      if (row.slash && all.filter((c) => c.slash).length >= lim.slash) {
        throw new BadRequestException(
          premium
            ? `Discord allows up to ${MAX_SLASH} slash commands per server — use a prefix command instead.`
            : premiumRequired(`The free plan includes ${lim.slash} slash commands.`, { limit: lim.slash }),
        );
      }
    }
    const saved = await this.cc.cmdRepo.save(existing ? { ...existing, ...row } : this.cc.cmdRepo.create({ ...row, guildId }));
    if ('counter' in b) await this.cc.cmdRepo.update({ id: saved.id }, { counter: int(b.counter, 0, 1_000_000_000, saved.counter) });
    this.cc.invalidate(guildId);
    const sync = await this.cc.syncGuild(guildId);
    void this.cc.log(guildId, `🧩 Command **${saved.name}** ${existing ? 'changed' : 'created'} by ${user.username ?? 'dashboard'}`);
    return { command: await this.cc.cmdRepo.findOne({ where: { id: saved.id } }), sync };
  }

  @Delete('commands/:id')
  async deleteCommand(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    const { user } = await this.guild(guildId, req);
    const c = await this.cc.cmdRepo.findOne({ where: { id, guildId } });
    if (!c) return { ok: true };
    await this.cc.removeSlash(guildId, c.discordCommandId);
    await this.cc.cmdRepo.delete({ id: c.id });
    await this.cc.cmdRepo.manager.query(`DELETE FROM cc_usage_daily WHERE command_id = $1`, [c.id]).catch(() => null);
    this.cc.invalidate(guildId);
    await this.cc.syncGuild(guildId);
    void this.cc.log(guildId, `🧩 Command **${c.name}** deleted by ${user.username ?? 'dashboard'}`);
    return { ok: true };
  }

  @Post('presets/:key')
  async addPreset(@Param('guildId') guildId: string, @Param('key') key: string, @Req() req: Request) {
    const { user } = await this.guild(guildId, req);
    const pack = CC_PRESETS[key];
    if (!pack) throw new NotFoundException('Unknown pack');
    const all = await this.cc.cmdRepo.find({ where: { guildId } });
    const taken = new Set(all.flatMap((c) => [c.name, ...c.aliases]));
    const reserved = this.cc.reservedNames();
    const added: string[] = [];
    const skipped: string[] = [];
    let slashCount = all.filter((c) => c.slash).length;
    const lim = await this.planLimits(guildId);
    const premium = await this.premium.isPremium(guildId);
    for (const p of pack) {
      const row = presetToRow(p);
      if (taken.has(row.name) || reserved.has(row.name) || all.length + added.length >= lim.commands || (!premium && row.action.roleId)) {
        skipped.push(row.name);
        continue;
      }
      if (row.slash && slashCount >= lim.slash) row.slash = false;
      row.aliases = row.aliases.filter((a) => !taken.has(a) && !reserved.has(a));
      await this.cc.cmdRepo.save(this.cc.cmdRepo.create({ ...row, guildId }));
      for (const n of [row.name, ...row.aliases]) taken.add(n);
      if (row.slash) slashCount += 1;
      added.push(row.name);
    }
    this.cc.invalidate(guildId);
    const sync = await this.cc.syncGuild(guildId);
    if (added.length) void this.cc.log(guildId, `🧩 Pack **${key}** added by ${user.username ?? 'dashboard'}: ${added.join(', ')}`);
    return { added, skipped, sync };
  }

  @Put('autoresponses/:id')
  async saveAutoresponse(@Param('guildId') guildId: string, @Param('id') id: string, @Body() b: Record<string, unknown>, @Req() req: Request) {
    await this.guild(guildId, req);
    const existing = id === 'new' ? null : await this.cc.arRepo.findOne({ where: { id, guildId } });
    if (id !== 'new' && !existing) throw new NotFoundException('Autoresponse not found');
    const lim = await this.planLimits(guildId);
    if (!existing && (await this.cc.arRepo.count({ where: { guildId } })) >= lim.autoresponses) {
      throw new BadRequestException(
        (await this.premium.isPremium(guildId))
          ? `A server can have up to ${lim.autoresponses} autoresponses.`
          : premiumRequired(`The free plan includes ${lim.autoresponses} autoresponses. Premium allows up to ${MAX_AUTORESPONSES}.`, { limit: lim.autoresponses }),
      );
    }
    const row = cleanAutoresponse(b);
    const saved = await this.cc.arRepo.save(existing ? { ...existing, ...row } : this.cc.arRepo.create({ ...row, guildId }));
    this.cc.invalidate(guildId);
    return saved;
  }

  @Delete('autoresponses/:id')
  async deleteAutoresponse(@Param('guildId') guildId: string, @Param('id') id: string, @Req() req: Request) {
    await this.guild(guildId, req);
    await this.cc.arRepo.delete({ id, guildId });
    this.cc.invalidate(guildId);
    return { ok: true };
  }

  /** Re-creates the server's slash commands (if someone deleted them by hand). */
  @Post('sync')
  async sync(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.guild(guildId, req);
    return this.cc.syncGuild(guildId);
  }
}

export type { CustomCommand };
