import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Context, On } from 'necord';
import type { ContextOf } from 'necord';

import { EmojiUsage, GuildMessageStat } from './entities/overview-stats.entities';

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
  ) {}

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
    } catch (e) {
      this.logger.debug(`emoji stat failed: ${(e as Error).message}`);
    }
  }
}
