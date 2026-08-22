import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { Repository } from 'typeorm';

import { SessionGuard } from '../../auth/session.guard';
import { StripeService } from '../../premium/stripe.service';
import { AdminAuditService } from '../admin-audit.service';
import { DevGuard, RequireCapability, type DevRequest } from '../dev.guard';
import { DbLoggerService } from './db-logger.service';
import { ErrorGroupsService } from './error-groups.service';
import { SystemLog, type ErrorGroupStatus } from './entities/log-entities';
import { IntegrationLogsService } from './integration-logs.service';
import { LogRetentionService } from './log-retention.service';

/** ТЗ этап 6: системные логи, audit, интеграции, ошибки, ретенция. */
@Controller('api/dev/logs')
@UseGuards(SessionGuard, DevGuard)
export class DevLogsController {
  constructor(
    @InjectRepository(SystemLog)
    private readonly logRepo: Repository<SystemLog>,
    private readonly dbLogger: DbLoggerService,
    private readonly errorGroups: ErrorGroupsService,
    private readonly integrations: IntegrationLogsService,
    private readonly retention: LogRetentionService,
    private readonly stripe: StripeService,
    private readonly audit: AdminAuditService,
  ) {}

  // ── System logs ──────────────────────────────────────────

  @Get('system')
  @Header('Cache-Control', 'no-store')
  async system(
    @Query('level') level?: string,
    @Query('module') module?: string,
    @Query('q') q?: string,
    @Query('guildId') guildId?: string,
    @Query('userId') userId?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ) {
    return this.buildQuery({ level, module, q, guildId, userId, before, limit }).getMany();
  }

  /** Same filters, streamed as CSV (ТЗ: экспорт выборки). */
  @Get('system/export.csv')
  async exportCsv(
    @Res() res: Response,
    @Query('level') level?: string,
    @Query('module') module?: string,
    @Query('q') q?: string,
  ) {
    const rows = await this.buildQuery({ level, module, q, limit: '5000' }).getMany();
    const header = ['created_at', 'level', 'module', 'message', 'guild_id', 'user_id', 'trace_id'];
    const body = rows.map((r) =>
      [r.createdAt.toISOString(), r.level, r.module ?? '', r.message, r.guildId ?? '', r.userId ?? '', r.traceId ?? '']
        .map(csvCell)
        .join(','),
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="logs.csv"');
    res.send([header.join(','), ...body].join('\n'));
  }

  /** Live tail. The client pauses by closing the stream. */
  @Sse('system/stream')
  tail(): Observable<{ data: string }> {
    return new Observable((subscriber) => {
      const unsubscribe = this.dbLogger.onEntry((entry) => {
        subscriber.next({ data: JSON.stringify(entry) });
      });
      const heartbeat = setInterval(() => subscriber.next({ data: '{"level":"ping"}' }), 25_000);
      return () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
    });
  }

  /** Entries sharing a trace id — the "related records" view. */
  @Get('system/trace/:traceId')
  trace(@Param('traceId') traceId: string) {
    return this.logRepo.find({
      where: { traceId },
      order: { createdAt: 'ASC' },
      take: 200,
    });
  }

  // ── Error groups ─────────────────────────────────────────

  @Get('errors')
  @Header('Cache-Control', 'no-store')
  errors(@Query('status') status?: string) {
    return this.errorGroups.list({ status });
  }

  @Post('errors/:id/status')
  @RequireCapability('write')
  async setErrorStatus(
    @Req() req: DevRequest,
    @Param('id') id: string,
    @Body() body: { status?: string; note?: string; assignedTo?: string },
  ) {
    const allowed: ErrorGroupStatus[] = ['new', 'in_progress', 'resolved', 'ignored'];
    if (!allowed.includes(body?.status as ErrorGroupStatus)) {
      throw new BadRequestException('Unknown status');
    }
    const updated = await this.errorGroups.setStatus(
      id,
      body!.status as ErrorGroupStatus,
      body?.note ?? null,
      body?.assignedTo ?? req.devUser!.discordId,
    );
    await this.audit.record(req, {
      action: 'logs.error_status',
      objectType: 'error_group',
      objectId: id,
      after: { status: body!.status, note: body?.note ?? null },
    });
    return updated;
  }

  // ── Integrations ─────────────────────────────────────────

  @Get('integrations/stripe')
  @Header('Cache-Control', 'no-store')
  stripeLogs(@Query('status') status?: string) {
    return this.integrations.listStripe({ status });
  }

  @Get('integrations/stripe/:id')
  async stripePayload(@Param('id') id: string) {
    const row = await this.integrations.getStripePayload(id);
    if (!row) throw new NotFoundException('Webhook log not found');
    return row;
  }

  /**
   * Replay a stored Stripe event through the normal handler (ТЗ: возможность
   * переотправить обработку вручную). The handlers are idempotent, so a replay
   * of an already-processed event is safe.
   */
  @Post('integrations/stripe/:id/replay')
  @RequireCapability('finances')
  async replayStripe(@Req() req: DevRequest, @Param('id') id: string) {
    const row = await this.integrations.getStripePayload(id);
    if (!row) throw new NotFoundException('Webhook log not found');
    try {
      await this.stripe.handleEvent(row.payload as never);
      await this.integrations.markStripe(id, 'replayed');
      await this.audit.record(req, {
        action: 'logs.stripe_replay',
        objectType: 'stripe_event',
        objectId: row.eventId,
        after: { eventType: row.eventType },
      });
      return { ok: true };
    } catch (e) {
      await this.integrations.markStripe(id, 'failed', (e as Error).message);
      throw new BadRequestException(`Replay failed: ${(e as Error).message}`);
    }
  }

  @Get('integrations/discord')
  @Header('Cache-Control', 'no-store')
  discordLogs(@Query('hours') hours?: string) {
    return this.integrations.discordSummary(Number(hours) || 24);
  }

  // ── Retention ────────────────────────────────────────────

  @Get('retention')
  @Header('Cache-Control', 'no-store')
  retentionStats() {
    return this.retention.stats();
  }

  @Post('retention/run')
  @RequireCapability('dataDelete')
  async runRetention(@Req() req: DevRequest) {
    const deleted = await this.retention.applyTtl();
    await this.audit.record(req, {
      action: 'logs.retention_run',
      objectType: 'system_logs',
      after: deleted,
    });
    return { deleted };
  }

  private buildQuery(opts: {
    level?: string;
    module?: string;
    q?: string;
    guildId?: string;
    userId?: string;
    before?: string;
    limit?: string;
  }) {
    const qb = this.logRepo
      .createQueryBuilder('l')
      .orderBy('l.created_at', 'DESC')
      .take(Math.min(Number(opts.limit) || 100, 5000));
    if (opts.level) qb.andWhere('l.level = :level', { level: opts.level });
    if (opts.module) qb.andWhere('l.module ILIKE :module', { module: `%${opts.module}%` });
    // Full-text-ish search: ILIKE over message keeps it simple and index-free;
    // a tsvector index is the upgrade if this ever gets slow.
    if (opts.q) qb.andWhere('l.message ILIKE :q', { q: `%${opts.q}%` });
    if (opts.guildId) qb.andWhere('l.guild_id = :guildId', { guildId: opts.guildId });
    if (opts.userId) qb.andWhere('l.user_id = :userId', { userId: opts.userId });
    if (opts.before) qb.andWhere('l.created_at < :before', { before: new Date(opts.before) });
    return qb;
  }
}

function csvCell(value: unknown): string {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
