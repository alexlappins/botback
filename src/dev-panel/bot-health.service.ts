import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Client } from 'discord.js';
import { execSync } from 'child_process';
import { cpuUsage, memoryUsage } from 'process';
import { DataSource } from 'typeorm';

import { StreamSubscription } from '../twitch/entities/stream-subscription.entity';

/** Boot-time constants: version, commit and when this process started. */
const BOOT_AT = new Date();
const VERSION = readVersion();
const COMMIT = readCommit();

@Injectable()
export class BotHealthService {
  private readonly logger = new Logger(BotHealthService.name);
  private lastCpu = cpuUsage();
  private lastCpuAt = Date.now();

  constructor(
    @Inject(Client) private readonly discord: Client,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  /** Top status bar + health block (ТЗ §дашборд). */
  async snapshot() {
    const shards = [...this.discord.ws.shards.values()].map((s) => ({
      id: s.id,
      status: s.status,
      ping: Math.round(s.ping),
      guilds: this.discord.guilds.cache.filter((g) => g.shardId === s.id).size,
    }));
    const ping = this.discord.ws.ping;
    // "degraded" is a real state: connected but answering slowly, or a shard
    // is reconnecting. Reporting only online/offline hides the interesting case.
    const status =
      !this.discord.isReady() || shards.every((s) => s.status !== 0)
        ? 'offline'
        : ping > 500 || shards.some((s) => s.status !== 0)
          ? 'degraded'
          : 'online';

    const [db, twitch] = await Promise.all([this.database(), this.twitch()]);

    return {
      status,
      uptimeMs: Date.now() - BOOT_AT.getTime(),
      bootedAt: BOOT_AT.toISOString(),
      version: VERSION,
      commit: COMMIT,
      gatewayPing: Math.round(ping),
      shards,
      process: this.processStats(),
      database: db,
      // Redis is not part of the stack yet; reported explicitly so the block
      // doesn't look broken (ТЗ lists it as planned infrastructure).
      redis: { configured: false },
      twitch,
    };
  }

  private processStats() {
    const mem = memoryUsage();
    const now = Date.now();
    const delta = cpuUsage(this.lastCpu);
    const elapsedMs = Math.max(1, now - this.lastCpuAt);
    this.lastCpu = cpuUsage();
    this.lastCpuAt = now;
    // user+system microseconds over wall-clock microseconds → % of one core.
    const cpuPercent = ((delta.user + delta.system) / 1000 / elapsedMs) * 100;
    return {
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
    };
  }

  private async database() {
    try {
      const [{ active }] = await this.dataSource.query<{ active: string }[]>(
        `SELECT COUNT(*)::text AS active FROM pg_stat_activity WHERE datname = current_database()`,
      );
      const [{ size }] = await this.dataSource.query<{ size: string }[]>(
        `SELECT pg_size_pretty(pg_database_size(current_database())) AS size`,
      );
      const pool = (this.dataSource.driver as { master?: { totalCount?: number; idleCount?: number } })
        .master;
      return {
        ok: true,
        activeConnections: Number(active),
        size,
        poolTotal: pool?.totalCount ?? null,
        poolIdle: pool?.idleCount ?? null,
      };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * EventSub health. A silent integration is invisible without this — the
   * whole reason the TZ calls it out.
   */
  private async twitch() {
    try {
      const repo = this.dataSource.getRepository(StreamSubscription);
      const [tracked, live] = await Promise.all([
        repo.count({ where: { platform: 'twitch' } }),
        repo.count({ where: { platform: 'twitch', isLive: true } }),
      ]);
      return {
        configured: Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_WEBHOOK_SECRET),
        webhookConfigured: Boolean(process.env.TWITCH_WEBHOOK_CALLBACK_URL),
        tracked,
        live,
      };
    } catch (e) {
      return { configured: false, error: (e as Error).message };
    }
  }
}

function readVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('../../package.json') as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** GIT_SHA is set by CI when available; otherwise ask git once at boot. */
function readCommit(): string {
  if (process.env.GIT_SHA) return process.env.GIT_SHA.slice(0, 8);
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    return 'unknown';
  }
}
