import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter } from 'events';
import { Repository } from 'typeorm';

import { BotEvent, type BotEventKind } from './entities/bot-event.entity';

export interface RecordEventInput {
  kind: BotEventKind;
  guildId?: string | null;
  guildName?: string | null;
  memberCount?: number | null;
  userId?: string | null;
  userTag?: string | null;
  amount?: number | null;
  currency?: string | null;
  source?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Writes the global event feed and pushes new rows to connected dashboards.
 *
 * The live channel is an in-process EventEmitter: the bot runs as a single
 * process today, and the TZ's shard-ready requirement is satisfied by keeping
 * the DB as the source of truth — a future Redis pub/sub only has to replace
 * this emitter, not the callers.
 */
@Injectable()
export class BotEventsService {
  private readonly logger = new Logger(BotEventsService.name);
  private readonly stream = new EventEmitter();

  constructor(
    @InjectRepository(BotEvent)
    private readonly repo: Repository<BotEvent>,
  ) {
    // A dashboard tab per developer is fine; the default cap of 10 is not.
    this.stream.setMaxListeners(50);
  }

  async record(input: RecordEventInput): Promise<void> {
    try {
      const row = await this.repo.save(
        this.repo.create({
          kind: input.kind,
          guildId: input.guildId ?? null,
          guildName: input.guildName ?? null,
          memberCount: input.memberCount ?? null,
          userId: input.userId ?? null,
          userTag: input.userTag ?? null,
          amount: input.amount ?? null,
          currency: input.currency ?? null,
          source: input.source ?? null,
          meta: input.meta ?? {},
        }),
      );
      this.stream.emit('event', row);
    } catch (e) {
      // Telemetry must never break the thing it observes.
      this.logger.warn(`bot event not recorded (${input.kind}): ${(e as Error).message}`);
    }
  }

  onEvent(listener: (event: BotEvent) => void): () => void {
    this.stream.on('event', listener);
    return () => this.stream.off('event', listener);
  }

  /** Newest first, cursor-paginated by created_at (ТЗ: no offset pagination). */
  async list(opts: { limit?: number; before?: string; kinds?: string[]; guildId?: string; userId?: string }) {
    const qb = this.repo
      .createQueryBuilder('e')
      .orderBy('e.created_at', 'DESC')
      .take(Math.min(opts.limit ?? 50, 200));
    if (opts.before) qb.andWhere('e.created_at < :before', { before: new Date(opts.before) });
    if (opts.kinds?.length) qb.andWhere('e.kind IN (:...kinds)', { kinds: opts.kinds });
    if (opts.guildId) qb.andWhere('e.guild_id = :guildId', { guildId: opts.guildId });
    if (opts.userId) qb.andWhere('e.user_id = :userId', { userId: opts.userId });
    return qb.getMany();
  }

  countSince(kind: BotEventKind, since: Date): Promise<number> {
    return this.repo
      .createQueryBuilder('e')
      .where('e.kind = :kind', { kind })
      .andWhere('e.created_at >= :since', { since })
      .getCount();
  }

  /** Daily counts for a sparkline, oldest first. */
  async dailySeries(kinds: BotEventKind[], days: number): Promise<Record<string, number[]>> {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.repo
      .createQueryBuilder('e')
      .select("to_char(date_trunc('day', e.created_at), 'YYYY-MM-DD')", 'day')
      .addSelect('e.kind', 'kind')
      .addSelect('COUNT(*)::int', 'count')
      .where('e.kind IN (:...kinds)', { kinds })
      .andWhere('e.created_at >= :since', { since })
      .groupBy('day')
      .addGroupBy('e.kind')
      .getRawMany<{ day: string; kind: string; count: number }>();

    const dayKeys = Array.from({ length: days }, (_, i) =>
      new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
    );
    const out: Record<string, number[]> = {};
    for (const kind of kinds) {
      const byDay = new Map(rows.filter((r) => r.kind === kind).map((r) => [r.day, r.count]));
      out[kind] = dayKeys.map((d) => byDay.get(d) ?? 0);
    }
    out.days = dayKeys as never;
    return out;
  }
}
