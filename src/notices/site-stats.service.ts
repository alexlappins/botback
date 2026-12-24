import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** Different source+path pairs kept per minute; anything above is dropped, so junk can't fill the table. */
const MAX_KEYS = 300;

/** 'www.Google.com' → 'google.com', anything odd → 'other'. */
export function cleanSource(raw: unknown): string {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
    .slice(0, 40);
  if (!s) return 'direct';
  return /^[a-z0-9][a-z0-9._-]*$/.test(s) ? s : 'other';
}

/** Public pages only; ids and tokens in the path are cut off. */
export function cleanPath(raw: unknown): string {
  const p = String(raw ?? '/').split(/[?#]/)[0].toLowerCase();
  const m = /^\/(?:$|(?:shop|docs)(?:\/[a-z0-9-]{1,60})?$|pricing$|custom-server$|privacy$|terms$|refund$|login$)/.exec(p);
  return m ? p.slice(0, 80) : '/other';
}

/** Daily counters: how many visits and clicks each source brought. Nothing about the person is stored. */
@Injectable()
export class SiteStatsService implements OnApplicationShutdown {
  private readonly logger = new Logger(SiteStatsService.name);
  private buffer = new Map<string, number>();

  constructor(@InjectDataSource() private readonly db: DataSource) {}

  add(kind: 'visit' | 'click', source: unknown, path: unknown): void {
    const key = [new Date().toISOString().slice(0, 10), kind, cleanSource(source), cleanPath(path)].join('|');
    if (!this.buffer.has(key) && this.buffer.size >= MAX_KEYS) return;
    this.buffer.set(key, (this.buffer.get(key) ?? 0) + 1);
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'site.stats' })
  async flush(): Promise<void> {
    if (!this.buffer.size) return;
    const rows = this.buffer;
    this.buffer = new Map();
    for (const [key, n] of rows) {
      const [day, kind, source, path] = key.split('|');
      await this.db
        .query(
          `INSERT INTO site_daily (day, kind, source, path, count) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (day, kind, source, path) DO UPDATE SET count = site_daily.count + EXCLUDED.count`,
          [day, kind, source, path, n],
        )
        .catch((e: Error) => this.logger.warn(`site stats: ${e.message}`));
    }
  }

  onApplicationShutdown(): Promise<void> {
    return this.flush();
  }

  /** Discord sent the person back after adding the bot: name the source of that install. */
  async attribute(guildId: string, source: string): Promise<void> {
    // The gateway event may arrive a little later than the redirect.
    for (let i = 0; i < 6; i++) {
      const rows = await this.db.query(
        `UPDATE bot_events SET source = $2 WHERE id = (
           SELECT id FROM bot_events WHERE kind = 'install' AND guild_id = $1 AND source = 'direct' AND created_at > now() - interval '10 minutes'
           ORDER BY created_at DESC LIMIT 1) RETURNING id`,
        [guildId, source],
      );
      // TypeORM returns [rows, count] for UPDATE.
      if ((Array.isArray(rows[0]) ? rows[0] : rows).length) return;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }

  async report(days: number) {
    const since = new Date(Date.now() - days * 86_400_000);
    const [sources, pages, installs, funnel] = await Promise.all([
      this.db.query(
        `SELECT source, SUM(count) FILTER (WHERE kind = 'visit')::int AS visits, SUM(count) FILTER (WHERE kind = 'click')::int AS clicks
           FROM site_daily WHERE day >= $1::date GROUP BY source ORDER BY 2 DESC NULLS LAST, 3 DESC NULLS LAST LIMIT 40`,
        [since],
      ),
      this.db.query(`SELECT path, SUM(count)::int AS visits FROM site_daily WHERE kind = 'visit' AND day >= $1::date GROUP BY path ORDER BY 2 DESC LIMIT 15`, [since]),
      this.db.query(`SELECT COALESCE(source, 'direct') AS source, COUNT(DISTINCT guild_id)::int AS installs FROM bot_events WHERE kind = 'install' AND created_at >= $1 GROUP BY 1`, [since]),
      this.db.query(
        `WITH i AS (SELECT guild_id, MIN(created_at) AS t FROM bot_events WHERE kind = 'install' AND guild_id IS NOT NULL AND created_at >= $1 GROUP BY 1)
         SELECT COUNT(*)::int AS installed,
                COUNT(*) FILTER (WHERE x.t < i.t + interval '1 hour')::int AS left_hour,
                COUNT(*) FILTER (WHERE x.t < i.t + interval '1 day')::int AS left_day,
                COUNT(x.t)::int AS left_any
           FROM i LEFT JOIN LATERAL (SELECT MIN(created_at) AS t FROM bot_events u WHERE u.kind = 'uninstall' AND u.guild_id = i.guild_id AND u.created_at > i.t) x ON true`,
        [since],
      ),
    ]);
    const by = new Map<string, { source: string; visits: number; clicks: number; installs: number }>();
    for (const s of sources) by.set(s.source, { source: s.source, visits: s.visits ?? 0, clicks: s.clicks ?? 0, installs: 0 });
    for (const s of installs) {
      const row = by.get(s.source) ?? { source: s.source, visits: 0, clicks: 0, installs: 0 };
      row.installs = s.installs;
      by.set(s.source, row);
    }
    return { days, sources: [...by.values()].sort((a, b) => b.installs - a.installs || b.visits - a.visits), pages, funnel: funnel[0] };
  }
}
