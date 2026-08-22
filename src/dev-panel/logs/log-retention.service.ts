import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** Days to keep each level (ТЗ этап 6). Audit log is never touched. */
const TTL_DAYS: Record<string, number> = {
  debug: 7,
  info: 14,
  warn: 30,
  error: 90,
  fatal: 90,
};

/** Whole partitions older than this are dropped outright. */
const PARTITION_KEEP_MONTHS = 4;

/**
 * Keeps the log tables from becoming unmanageable (ТЗ этап 6).
 *
 * Two mechanisms, on purpose:
 *   • monthly partitions — dropping a partition is instant, unlike a DELETE
 *     of millions of rows that has to be vacuumed afterwards;
 *   • per-level DELETE inside recent partitions — because debug and error have
 *     very different lifetimes and a partition holds both.
 */
@Injectable()
export class LogRetentionService {
  private readonly logger = new Logger(LogRetentionService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Runs early, before the daily traffic peak. */
  @Cron('20 4 * * *')
  async nightly(): Promise<void> {
    await this.ensurePartitions().catch((e) =>
      this.logger.error(`partition creation failed: ${(e as Error).message}`),
    );
    await this.applyTtl().catch((e) =>
      this.logger.error(`ttl cleanup failed: ${(e as Error).message}`),
    );
    await this.dropOldPartitions().catch((e) =>
      this.logger.error(`partition drop failed: ${(e as Error).message}`),
    );
  }

  /** Create this month's and next month's partitions if they don't exist. */
  async ensurePartitions(): Promise<void> {
    if (!(await this.isPartitioned())) return;
    for (const offset of [0, 1]) {
      const start = new Date();
      start.setUTCDate(1);
      start.setUTCHours(0, 0, 0, 0);
      start.setUTCMonth(start.getUTCMonth() + offset);
      const end = new Date(start);
      end.setUTCMonth(end.getUTCMonth() + 1);

      const name = `system_logs_${start.toISOString().slice(0, 7).replace('-', '_')}`;
      await this.dataSource.query(
        `CREATE TABLE IF NOT EXISTS ${name}
         PARTITION OF system_logs
         FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      );
    }
  }

  async applyTtl(): Promise<Record<string, number>> {
    const deleted: Record<string, number> = {};
    for (const [level, days] of Object.entries(TTL_DAYS)) {
      const cutoff = new Date(Date.now() - days * 86_400_000);
      const res = await this.dataSource.query(
        `DELETE FROM system_logs WHERE level = $1 AND created_at < $2`,
        [level, cutoff],
      );
      deleted[level] = Array.isArray(res) ? ((res[1] as number) ?? 0) : 0;
    }
    // Integration logs share the shortest sensible lifetime.
    await this.dataSource.query(
      `DELETE FROM discord_api_logs WHERE created_at < NOW() - INTERVAL '30 days'`,
    );
    await this.dataSource.query(
      `DELETE FROM stripe_webhook_logs WHERE created_at < NOW() - INTERVAL '90 days'`,
    );
    return deleted;
  }

  private async dropOldPartitions(): Promise<void> {
    if (!(await this.isPartitioned())) return;
    const cutoff = new Date();
    cutoff.setUTCMonth(cutoff.getUTCMonth() - PARTITION_KEEP_MONTHS);
    const prefix = 'system_logs_';
    const rows = await this.dataSource.query<{ tablename: string }[]>(
      `SELECT tablename FROM pg_tables WHERE tablename LIKE '${prefix}%'`,
    );
    for (const row of rows) {
      const stamp = row.tablename.slice(prefix.length).replace('_', '-');
      if (!/^\d{4}-\d{2}$/.test(stamp)) continue;
      if (new Date(`${stamp}-01T00:00:00Z`) >= cutoff) continue;
      this.logger.log(`Dropping old log partition ${row.tablename}`);
      await this.dataSource.query(`DROP TABLE IF EXISTS ${row.tablename}`);
    }
  }

  /** The table is only partitioned when the migration created it that way. */
  private async isPartitioned(): Promise<boolean> {
    const rows = await this.dataSource.query<{ relkind: string }[]>(
      `SELECT relkind FROM pg_class WHERE relname = 'system_logs'`,
    );
    return rows[0]?.relkind === 'p';
  }

  /** Sizes for the retention panel. */
  async stats() {
    const [logs] = await this.dataSource.query<{ total: string; size: string }[]>(
      `SELECT COUNT(*)::text AS total, pg_size_pretty(pg_total_relation_size('system_logs')) AS size
       FROM system_logs`,
    );
    const byLevel = await this.dataSource.query<{ level: string; count: string }[]>(
      `SELECT level, COUNT(*)::text AS count FROM system_logs GROUP BY level`,
    );
    return {
      total: Number(logs?.total ?? 0),
      size: logs?.size ?? '0 bytes',
      partitioned: await this.isPartitioned(),
      ttlDays: TTL_DAYS,
      byLevel: Object.fromEntries(byLevel.map((r) => [r.level, Number(r.count)])),
    };
  }
}
