import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Context, On } from 'necord';
import type { ContextOf } from 'necord';

import { LogEvent } from '../logs/entities/log-event.entity';
import { EmojiUsage, GuildMessageStat } from './entities/overview-stats.entities';

/** Reaction spike: N reactions in one channel inside the window (правки §5). */
const SPIKE_WINDOW_MS = 5 * 60_000;
const SPIKE_THRESHOLD = 25;
const SPIKE_COOLDOWN_MS = 30 * 60_000;

/**
 * Passive collectors feeding the dashboard Overview: per-day message counts
 * and reaction usage. Both are fire-and-forget — a failure here must never
 * affect message handling.
 */
@Injectable()
export class OverviewStatsListeners {
  private readonly logger = new Logger(OverviewStatsListeners.name);

  constructor(
    @InjectRepository(GuildMessageStat)
    private readonly messageStatRepo: Repository<GuildMessageStat>,
    @InjectRepository(EmojiUsage)
    private readonly emojiRepo: Repository<EmojiUsage>,
    @InjectRepository(LogEvent)
    private readonly logEventRepo: Repository<LogEvent>,
  ) {}

  /** `guildId:channelId` → reaction timestamps inside the rolling window. */
  private readonly spikeWindow = new Map<string, number[]>();
  private readonly spikeCooldown = new Map<string, number>();
  /** Sweep counter: both maps gain a key per channel and would grow forever. */
  private spikeCalls = 0;

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  @On('messageCreate')
  async onMessage(@Context() [message]: ContextOf<'messageCreate'>) {
    try {
      if (!message.guildId || message.author?.bot) return;
      const day = this.today();
      // Upsert + increment in one statement — no read-modify-write race.
      await this.messageStatRepo.query(
        `INSERT INTO guild_message_stats (guild_id, day, count) VALUES ($1, $2, 1)
         ON CONFLICT (guild_id, day) DO UPDATE SET count = guild_message_stats.count + 1`,
        [message.guildId, day],
      );
    } catch (e) {
      this.logger.debug(`message stat failed: ${(e as Error).message}`);
    }
  }

  @On('messageReactionAdd')
  async onReaction(@Context() [reaction, user]: ContextOf<'messageReactionAdd'>) {
    try {
      const guildId = reaction.message.guildId;
      if (!guildId || user.bot) return;
      const emoji = reaction.emoji;
      const isCustom = Boolean(emoji.id);
      await this.emojiRepo.insert({
        guildId,
        emojiKey: emoji.id ?? emoji.name ?? '?',
        emojiName: emoji.name ?? 'emoji',
        isCustom,
        display: isCustom ? `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>` : (emoji.name ?? '❔'),
      });

      await this.trackSpike(guildId, reaction.message.channelId);
    } catch (e) {
      this.logger.debug(`emoji stat failed: ${(e as Error).message}`);
    }
  }

  /**
   * Counts reactions per channel in memory and records one feed event when a
   * channel lights up. In-memory on purpose: a missed spike after a restart is
   * harmless, and this runs on every reaction in the guild.
   */
  private async trackSpike(guildId: string, channelId: string) {
    const key = `${guildId}:${channelId}`;
    const now = Date.now();
    if (++this.spikeCalls % 500 === 0) this.sweepSpikeMaps(now);

    const hits = (this.spikeWindow.get(key) ?? []).filter((t) => now - t < SPIKE_WINDOW_MS);
    hits.push(now);
    this.spikeWindow.set(key, hits);

    if (hits.length < SPIKE_THRESHOLD) return;
    const lastFired = this.spikeCooldown.get(key) ?? 0;
    if (now - lastFired < SPIKE_COOLDOWN_MS) return;
    this.spikeCooldown.set(key, now);

    await this.logEventRepo.save(
      this.logEventRepo.create({
        guildId,
        type: 'activity',
        kind: 'reaction_spike',
        payload: {
          channelId,
          count: hits.length,
          windowMinutes: SPIKE_WINDOW_MS / 60_000,
        },
      }),
    );
    this.spikeWindow.set(key, []);
  }

  /** Drop channels that went quiet, so the maps track live activity only. */
  private sweepSpikeMaps(now: number): void {
    for (const [key, hits] of this.spikeWindow) {
      if (!hits.length || now - hits[hits.length - 1] > SPIKE_WINDOW_MS) {
        this.spikeWindow.delete(key);
      }
    }
    for (const [key, firedAt] of this.spikeCooldown) {
      if (now - firedAt > SPIKE_COOLDOWN_MS) this.spikeCooldown.delete(key);
    }
  }
}
