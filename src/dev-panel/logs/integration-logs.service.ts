import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { Repository } from 'typeorm';

import { DiscordApiLog, StripeWebhookLog } from './entities/log-entities';

/**
 * Integration-side logs (ТЗ этап 6): Stripe deliveries and Discord REST
 * trouble. A silent integration is the failure mode nobody notices — these
 * tables exist so "it just stopped working" has an answer.
 */
@Injectable()
export class IntegrationLogsService implements OnModuleInit {
  private readonly logger = new Logger(IntegrationLogsService.name);

  constructor(
    @InjectRepository(StripeWebhookLog)
    private readonly stripeRepo: Repository<StripeWebhookLog>,
    @InjectRepository(DiscordApiLog)
    private readonly discordRepo: Repository<DiscordApiLog>,
    @Inject(Client) private readonly discord: Client,
  ) {}

  onModuleInit(): void {
    // discord.js surfaces rate limits on the REST manager, not the client.
    this.discord.rest.on('rateLimited', (info) => {
      void this.recordDiscord({
        kind: 'rate_limit',
        route: String(info.route ?? info.url ?? 'unknown'),
        method: String(info.method ?? ''),
        retryAfterMs: Math.round(Number(info.timeToReset ?? 0)),
        global: Boolean(info.global),
        message: `bucket ${String(info.hash ?? '')}`.trim(),
      });
    });
    this.discord.on('error', (err) => {
      void this.recordDiscord({
        kind: 'server_error',
        route: 'gateway',
        message: err.message,
      });
    });
  }

  async recordDiscord(input: {
    kind: string;
    route: string;
    method?: string;
    status?: number;
    retryAfterMs?: number;
    global?: boolean;
    message?: string;
  }): Promise<void> {
    await this.discordRepo
      .insert({
        kind: input.kind,
        route: input.route.slice(0, 256),
        method: input.method?.slice(0, 8) ?? null,
        status: input.status ?? null,
        retryAfterMs: input.retryAfterMs ?? null,
        global: input.global ?? false,
        message: input.message?.slice(0, 500) ?? null,
      })
      .catch(() => null);
  }

  /** Called by the Stripe webhook controller before and after processing. */
  async recordStripe(
    eventId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const row = await this.stripeRepo.save(
        this.stripeRepo.create({
          eventId,
          eventType,
          status: 'received',
          // Trimmed: Stripe payloads can be large and we only need enough to
          // understand and replay the event.
          payload: JSON.parse(JSON.stringify(payload).slice(0, 60_000)) as Record<string, unknown>,
        }),
      );
      return row.id;
    } catch (e) {
      this.logger.warn(`stripe log failed: ${(e as Error).message}`);
      return null;
    }
  }

  async markStripe(id: string | null, status: string, error?: string | null): Promise<void> {
    if (!id) return;
    await this.stripeRepo
      .update({ id }, { status, error: error?.slice(0, 2000) ?? null, processedAt: new Date() })
      .catch(() => null);
  }

  listStripe(opts: { status?: string; limit?: number } = {}) {
    const qb = this.stripeRepo
      .createQueryBuilder('l')
      .select([
        'l.id', 'l.eventId', 'l.eventType', 'l.status', 'l.error', 'l.processedAt', 'l.createdAt',
      ])
      .orderBy('l.created_at', 'DESC')
      .take(Math.min(opts.limit ?? 100, 200));
    if (opts.status) qb.andWhere('l.status = :status', { status: opts.status });
    return qb.getMany();
  }

  getStripePayload(id: string) {
    return this.stripeRepo.findOne({ where: { id } });
  }

  /** Discord failures grouped per endpoint — the shape that suggests a fix. */
  async discordSummary(hours = 24) {
    const since = new Date(Date.now() - hours * 3_600_000);
    return this.discordRepo
      .createQueryBuilder('l')
      .select('l.route', 'route')
      .addSelect('l.kind', 'kind')
      .addSelect('COUNT(*)::int', 'count')
      .addSelect('MAX(l.created_at)', 'lastAt')
      .addSelect('MAX(l.retry_after_ms)::int', 'maxRetryAfterMs')
      .where('l.created_at >= :since', { since })
      .groupBy('l.route')
      .addGroupBy('l.kind')
      .orderBy('COUNT(*)', 'DESC')
      .limit(30)
      .getRawMany<{ route: string; kind: string; count: number; lastAt: string; maxRetryAfterMs: number }>();
  }
}
