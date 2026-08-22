import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Context, On } from 'necord';
import type { ContextOf } from 'necord';
import { Repository } from 'typeorm';

import { BotEventsService } from './bot-events.service';
import { BlockedGuild } from './entities/block.entities';
import { BotGuildActivity, BotUserActivity } from './entities/bot-metrics.entities';

/** Server-count milestones worth an event in the feed (ТЗ §лента: milestone). */
const MILESTONES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000];

/**
 * Passive collectors behind the dev dashboard: installs/uninstalls, command
 * volume, and the two "who is actually active" tables. All fire-and-forget —
 * a failure here must never affect the bot's real work.
 */
@Injectable()
export class BotTelemetryListeners {
  private readonly logger = new Logger(BotTelemetryListeners.name);

  constructor(
    private readonly events: BotEventsService,
    @InjectRepository(BotUserActivity)
    private readonly userActivityRepo: Repository<BotUserActivity>,
    @InjectRepository(BotGuildActivity)
    private readonly guildActivityRepo: Repository<BotGuildActivity>,
    @InjectRepository(BlockedGuild)
    private readonly blockRepo: Repository<BlockedGuild>,
  ) {}

  @On('guildCreate')
  async onGuildCreate(@Context() [guild]: ContextOf<'guildCreate'>) {
    try {
      // A blocked guild stays blocked across re-invites (ТЗ этап 3).
      const blocked = await this.blockRepo.findOne({ where: { guildId: guild.id } });
      if (blocked) {
        this.logger.warn(`Leaving blocked guild ${guild.id} (${guild.name})`);
        await guild.leave().catch(() => null);
        return;
      }
      const inviter = await guild
        .fetchOwner()
        .then((o) => o.user)
        .catch(() => null);
      await this.events.record({
        kind: 'install',
        guildId: guild.id,
        guildName: guild.name,
        memberCount: guild.memberCount ?? null,
        userId: inviter?.id ?? null,
        userTag: inviter?.tag ?? null,
        // Real attribution lands in stage 8; until then every install is direct.
        source: 'direct',
        meta: { createdAt: new Date(guild.createdTimestamp).toISOString() },
      });
      await this.checkMilestone(guild.client.guilds.cache.size);
    } catch (e) {
      this.logger.debug(`install event failed: ${(e as Error).message}`);
    }
  }

  @On('guildDelete')
  async onGuildDelete(@Context() [guild]: ContextOf<'guildDelete'>) {
    try {
      // joinedTimestamp is null when the guild was never fully cached.
      const installedFor = guild.joinedTimestamp
        ? Date.now() - guild.joinedTimestamp
        : null;
      await this.events.record({
        kind: 'uninstall',
        guildId: guild.id,
        guildName: guild.name ?? null,
        memberCount: guild.memberCount ?? null,
        meta: installedFor ? { installedForDays: Math.round(installedFor / 86_400_000) } : {},
      });
    } catch (e) {
      this.logger.debug(`uninstall event failed: ${(e as Error).message}`);
    }
  }

  @On('interactionCreate')
  async onInteraction(@Context() [interaction]: ContextOf<'interactionCreate'>) {
    try {
      if (interaction.user?.bot) return;
      // "Unique users" counts anyone who interacted, not just slash commands —
      // buttons and selects are interactions with the bot too (ТЗ §9).
      await this.touchUser(interaction.user.id);
      if (interaction.guildId) {
        await this.touchGuild(interaction.guildId, interaction.isChatInputCommand());
      }
    } catch (e) {
      this.logger.debug(`interaction telemetry failed: ${(e as Error).message}`);
    }
  }

  private async touchUser(userId: string): Promise<void> {
    await this.userActivityRepo.query(
      `INSERT INTO bot_user_activity (user_id, first_seen_at, last_seen_at)
       VALUES ($1, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET last_seen_at = NOW()`,
      [userId],
    );
  }

  private async touchGuild(guildId: string, isCommand: boolean): Promise<void> {
    await this.guildActivityRepo.query(
      `INSERT INTO bot_guild_activity (guild_id, last_active_at, commands_total)
       VALUES ($1, NOW(), $2)
       ON CONFLICT (guild_id) DO UPDATE
         SET last_active_at = NOW(),
             commands_total = bot_guild_activity.commands_total + $2`,
      [guildId, isCommand ? 1 : 0],
    );
  }

  /** Fires once per threshold — the event table itself is the dedup check. */
  private async checkMilestone(guildCount: number): Promise<void> {
    const hit = MILESTONES.find((m) => m === guildCount);
    if (!hit) return;
    const already = await this.events.list({ kinds: ['milestone'], limit: 50 });
    if (already.some((e) => e.meta?.guilds === hit)) return;
    await this.events.record({
      kind: 'milestone',
      meta: { guilds: hit, label: `${hit} servers` },
    });
  }
}
