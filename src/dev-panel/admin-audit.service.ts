import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Repository } from 'typeorm';

import { AdminAuditLog } from './entities/admin-audit-log.entity';
import type { DevRole } from './entities/dev-user.entity';

export interface AuditEntry {
  action: string;
  objectType?: string | null;
  objectId?: string | null;
  objectLabel?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/** Writes the append-only admin audit trail (ТЗ §1). */
@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(
    @InjectRepository(AdminAuditLog)
    private readonly repo: Repository<AdminAuditLog>,
  ) {}

  async record(
    req: Request,
    entry: AuditEntry,
    actor?: { id: string; username?: string; role?: DevRole },
  ): Promise<void> {
    const sessionUser = (req as Request & { user?: { id: string; username?: string } }).user;
    const actorId = actor?.id ?? sessionUser?.id;
    if (!actorId) return;
    try {
      await this.repo.save(
        this.repo.create({
          actorId,
          actorName: actor?.username ?? sessionUser?.username ?? null,
          actorRole: actor?.role ?? null,
          action: entry.action,
          objectType: entry.objectType ?? null,
          objectId: entry.objectId ?? null,
          objectLabel: entry.objectLabel ?? null,
          valueBefore: entry.before ?? null,
          valueAfter: entry.after ?? null,
          ip: clientIp(req),
        }),
      );
    } catch (e) {
      // An audit failure must never swallow the action itself, but it must be
      // loud — a silently missing trail is worse than a noisy one.
      this.logger.error(`audit write failed for ${entry.action}: ${(e as Error).message}`);
    }
  }

  /** Newest first, cursor-paginated by created_at. */
  async list(opts: { limit?: number; before?: string; actorId?: string; action?: string }) {
    const qb = this.repo
      .createQueryBuilder('a')
      .orderBy('a.created_at', 'DESC')
      .take(Math.min(opts.limit ?? 50, 200));
    if (opts.before) qb.andWhere('a.created_at < :before', { before: new Date(opts.before) });
    if (opts.actorId) qb.andWhere('a.actor_id = :actorId', { actorId: opts.actorId });
    if (opts.action) qb.andWhere('a.action LIKE :action', { action: `${opts.action}%` });
    return qb.getMany();
  }
}

/** Behind nginx the real address is in x-forwarded-for (trust proxy is on). */
function clientIp(req: Request): string | null {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.ip ?? null;
}
