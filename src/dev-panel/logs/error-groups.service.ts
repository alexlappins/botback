import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { Repository } from 'typeorm';

import { ErrorGroup, type ErrorGroupStatus } from './entities/log-entities';

@Injectable()
export class ErrorGroupsService {
  constructor(
    @InjectRepository(ErrorGroup)
    private readonly repo: Repository<ErrorGroup>,
  ) {}

  /**
   * Fingerprint = type + module + the message with volatile parts stripped.
   * Without normalisation every id, snowflake and timestamp would produce its
   * own "unique" error and grouping would be pointless.
   */
  private fingerprint(type: string, module: string, message: string): string {
    const normalised = message
      .replace(/\b\d{15,25}\b/g, '{id}')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '{uuid}')
      .replace(/\b\d+\b/g, '{n}')
      .slice(0, 300);
    return createHash('sha1').update(`${type}|${module}|${normalised}`).digest('hex').slice(0, 40);
  }

  async record(input: {
    type: string;
    module: string;
    message: string;
    stack?: string | null;
    guildId?: string | null;
  }): Promise<void> {
    const fingerprint = this.fingerprint(input.type, input.module, input.message);
    const now = new Date();
    // One statement: insert or bump. A concurrent burst of the same error must
    // not create duplicate groups.
    // The explicit casts matter: `updated_at` is `timestamp` when TypeORM created
    // the table and `timestamptz` when the SQL migration did, and Postgres refuses
    // one untyped parameter used for both ("inconsistent types deduced").
    await this.repo.query(
      `INSERT INTO error_groups
         (fingerprint, type, module, message, stack, count, guild_ids, status, first_seen_at, last_seen_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, $6::text[], 'new', $7::timestamptz, $7::timestamptz, $7::timestamptz)
       ON CONFLICT (fingerprint) DO UPDATE SET
         count = error_groups.count + 1,
         last_seen_at = $7::timestamptz,
         updated_at = $7::timestamptz,
         stack = COALESCE(error_groups.stack, EXCLUDED.stack),
         guild_ids = (
           SELECT ARRAY(SELECT DISTINCT unnest(error_groups.guild_ids || EXCLUDED.guild_ids) LIMIT 200)
         ),
         -- A resolved error that comes back is a regression, not a resolved one.
         status = CASE WHEN error_groups.status = 'resolved' THEN 'new' ELSE error_groups.status END`,
      [
        fingerprint,
        input.type.slice(0, 128),
        input.module.slice(0, 64),
        input.message.slice(0, 2000),
        input.stack?.slice(0, 8000) ?? null,
        input.guildId ? [input.guildId] : [],
        now,
      ],
    );
  }

  async list(opts: { status?: string; limit?: number } = {}) {
    const qb = this.repo
      .createQueryBuilder('g')
      .orderBy('g.last_seen_at', 'DESC')
      .take(Math.min(opts.limit ?? 100, 200));
    if (opts.status) qb.andWhere('g.status = :status', { status: opts.status });
    const rows = await qb.getMany();
    return rows.map((g) => ({ ...g, guilds: g.guildIds?.length ?? 0 }));
  }

  async setStatus(id: string, status: ErrorGroupStatus, note?: string | null, assignedTo?: string | null) {
    await this.repo.update({ id }, { status, note: note ?? null, assignedTo: assignedTo ?? null });
    return this.repo.findOne({ where: { id } });
  }
}
