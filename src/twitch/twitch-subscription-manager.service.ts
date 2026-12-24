import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { Client } from 'discord.js';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';

import { PlatformEventSubscription } from './entities/platform-event-subscription.entity';
import { StreamSubscription } from './entities/stream-subscription.entity';
import { TwitchHelixService } from './twitch-helix.service';
import { TwitchTokenService } from './twitch-token.service';

/**
 * Owns the Twitch-side state for our EventSub subscriptions.
 *
 * Webhook transport (vs the old WebSocket one):
 *   - Subscriptions persist across bot restarts — Twitch keeps them in its own
 *     store. No session_id, no keepalive, no reconnect machinery.
 *   - On bootstrap we reconcile: pull what Twitch thinks we own, line it up
 *     with our DB, and add what's missing. Stale subs at Twitch (e.g. ones we
 *     forgot to delete) get cleaned up.
 *   - Add/remove flows mirror the WS ones — same public method names so the
 *     admin service doesn't care which transport we use.
 */
@Injectable()
export class TwitchSubscriptionManagerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TwitchSubscriptionManagerService.name);
  private readonly subscriptionTypes = ['stream.online', 'stream.offline'];

  constructor(
    private readonly config: ConfigService,
    private readonly tokens: TwitchTokenService,
    private readonly helix: TwitchHelixService,
    @InjectRepository(StreamSubscription)
    private readonly streamRepo: Repository<StreamSubscription>,
    @InjectRepository(PlatformEventSubscription)
    private readonly platformSubRepo: Repository<PlatformEventSubscription>,
    @Inject(Client) private readonly discord: Client,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.tokens.isConfigured()) return;
    if (!this.webhookConfigured()) {
      this.logger.warn(
        'TWITCH_WEBHOOK_CALLBACK_URL / TWITCH_WEBHOOK_SECRET not set — Twitch subscriptions cannot be created. Fill them in .env and restart.',
      );
      return;
    }
    try {
      await this.reconcile();
    } catch (e) {
      this.logger.error(`Twitch bootstrap reconcile failed: ${(e as Error).message}`);
    }
  }

  /**
   * Twitch revokes a subscription after repeated delivery failures
   * (notification_failures_exceeded) and never tells us again. Reconciling
   * only at boot meant a revoked sub stayed dead until the next deploy — the
   * classic "it just stopped working" (ТЗ №2). Hourly is cheap: one list call.
   */
  @Cron('15 * * * *')
  async hourlyReconcile(): Promise<void> {
    if (!this.tokens.isConfigured() || !this.webhookConfigured()) return;
    await this.reconcile().catch((e) =>
      this.logger.error(`Twitch hourly reconcile failed: ${(e as Error).message}`),
    );
  }

  /** Drop and recreate both EventSub subs for one streamer (dashboard button). */
  async resubscribe(stream: StreamSubscription): Promise<void> {
    const old = (await this.platformSubRepo.find({ where: { streamSubscriptionId: stream.id } })).filter((r) => r.platformSubscriptionId);
    await this.removeSubscriptionsFor(stream.id, true);
    await this.ensureSubscriptionsFor(stream);
    // Other servers with the same streamer now use the new subscription.
    for (const o of old) {
      const now = await this.platformSubRepo.findOne({ where: { streamSubscriptionId: stream.id, eventType: o.eventType } });
      if (now?.platformSubscriptionId) {
        await this.platformSubRepo.update(
          { platformSubscriptionId: o.platformSubscriptionId!, eventType: o.eventType },
          { platformSubscriptionId: now.platformSubscriptionId },
        );
      }
    }
  }

  /** Create stream.online + stream.offline subs for a new DB row. */
  async ensureSubscriptionsFor(stream: StreamSubscription): Promise<void> {
    if (!this.tokens.isConfigured() || !this.webhookConfigured()) {
      this.logger.warn(`Skipping ensureSubscriptionsFor(${stream.platformUsername}) — Twitch not configured`);
      return;
    }
    for (const type of this.subscriptionTypes) {
      await this.createOne(stream, type);
    }
  }

  /** Delete all platform-side subs for a stream-subscription row, then drop our mapping. */
  async removeSubscriptionsFor(streamSubscriptionId: string, force = false): Promise<void> {
    const rows = await this.platformSubRepo.find({ where: { streamSubscriptionId } });
    for (const r of rows) {
      if (r.platformSubscriptionId) {
        // Twitch keeps one subscription per streamer: other servers that follow
        // the same streamer use it too, so delete it only with the last one.
        const shared = force ? 0 : await this.platformSubRepo.count({
          where: { platformSubscriptionId: r.platformSubscriptionId, streamSubscriptionId: Not(streamSubscriptionId) },
        });
        if (shared) continue;
        try {
          await this.helix.deleteEventSubSubscription(r.platformSubscriptionId);
        } catch (e) {
          this.logger.warn(
            `Failed to delete Twitch subscription ${r.platformSubscriptionId}: ${(e as Error).message}`,
          );
        }
      }
    }
    await this.platformSubRepo.delete({ streamSubscriptionId });
  }

  // ── Bootstrap reconciliation ─────────────────────────────

  private async reconcile(): Promise<void> {
    const remote = await this.helix.listEventSubSubscriptions();
    const ourCallback = this.callbackUrl();
    // Only touch subscriptions pointing at our callback URL — other apps
    // sharing the same TWITCH_CLIENT_ID (none today, but futureproof) shouldn't
    // see their subs get nuked.
    // Only stream.online/offline are managed here. Event-alert subs
    // (channel.follow/subscribe/cheer/raid/…) share the same callback but are
    // owned by EventAlertsService — garbage-collecting them hourly would kill
    // follower/sub/raid alerts right after a streamer connects.
    const ours = remote.filter(
      (r) =>
        r.transport.method === 'webhook' &&
        r.transport.callback === ourCallback &&
        this.subscriptionTypes.includes(r.type),
    );

    // Build lookup: (broadcaster_user_id + type) → remote subscription row.
    const remoteByKey = new Map<string, (typeof ours)[number]>();
    for (const r of ours) {
      const key = `${r.condition.broadcaster_user_id}/${r.type}`;
      remoteByKey.set(key, r);
    }

    const allStreams = await this.streamRepo.find({
      where: { platform: 'twitch', enabled: true },
    });
    // Skip servers the bot is no longer in (kicked / server deleted): their
    // subs are dropped by the GC below and come back by themselves on the next
    // hourly run if the bot is re-added. Only when the gateway is ready and the
    // guild cache is filled — at boot the cache is empty and every stream
    // would look orphaned.
    const cacheReady = this.discord.isReady() && this.discord.guilds.cache.size > 0;
    const streams = cacheReady
      ? allStreams.filter((s) => this.discord.guilds.cache.has(s.guildId))
      : allStreams;
    if (cacheReady && streams.length < allStreams.length) {
      this.logger.log(
        `Skipping ${allStreams.length - streams.length} Twitch subs of servers the bot has left`,
      );
    }
    this.logger.log(
      `Reconciling Twitch subs: ${streams.length} streamers × ${this.subscriptionTypes.length} types, ${ours.length} live at Twitch`,
    );

    // 1) For each desired (streamer, type), make sure both Twitch + our DB
    //    agree. Recreate misses; sync our platform_subscription_id.
    const seenRemoteIds = new Set<string>();
    for (const s of streams) {
      for (const type of this.subscriptionTypes) {
        const key = `${s.platformUserId}/${type}`;
        const remoteSub = remoteByKey.get(key);
        let dbRow = await this.platformSubRepo.findOne({
          where: { streamSubscriptionId: s.id, eventType: type },
        });
        if (remoteSub && (remoteSub.status === 'enabled' || remoteSub.status.startsWith('webhook_callback_verification_pending'))) {
          // All good Twitch-side; just make sure DB has the id.
          if (!dbRow) {
            dbRow = await this.platformSubRepo.save(
              this.platformSubRepo.create({
                streamSubscriptionId: s.id,
                platform: 'twitch',
                eventType: type,
                platformSubscriptionId: remoteSub.id,
              }),
            );
          } else if (dbRow.platformSubscriptionId !== remoteSub.id) {
            dbRow.platformSubscriptionId = remoteSub.id;
            await this.platformSubRepo.save(dbRow);
          }
          seenRemoteIds.add(remoteSub.id);
          continue;
        }
        // Either Twitch lost it (revoked / failed / never created) or it's in
        // a bad state. Drop the bad remote sub (if any) and recreate.
        if (remoteSub) {
          try {
            await this.helix.deleteEventSubSubscription(remoteSub.id);
          } catch {
            // best-effort
          }
          seenRemoteIds.add(remoteSub.id);
        }
        try {
          await this.createOne(s, type);
        } catch (e) {
          this.logger.warn(
            `Recreate ${type} for ${s.platformUsername} failed: ${(e as Error).message}`,
          );
        }
      }
    }

    // 2) Garbage-collect: any remote sub we own but don't track in DB is a zombie.
    for (const r of ours) {
      if (seenRemoteIds.has(r.id)) continue;
      this.logger.log(`Garbage-collecting orphan Twitch sub ${r.id} (${r.type})`);
      try {
        await this.helix.deleteEventSubSubscription(r.id);
      } catch (e) {
        this.logger.warn(`Delete orphan ${r.id} failed: ${(e as Error).message}`);
      }
    }
  }

  // ── Single subscription create ───────────────────────────

  private async createOne(stream: StreamSubscription, type: string): Promise<void> {
    let row = await this.platformSubRepo.findOne({
      where: { streamSubscriptionId: stream.id, eventType: type },
    });
    if (!row) {
      row = await this.platformSubRepo.save(
        this.platformSubRepo.create({
          streamSubscriptionId: stream.id,
          platform: 'twitch',
          eventType: type,
        }),
      );
    }
    const create = () =>
      this.helix.createWebhookSubscription({
        type,
        version: '1',
        condition: { broadcaster_user_id: stream.platformUserId },
        callback: this.callbackUrl(),
        secret: this.config.getOrThrow<string>('TWITCH_WEBHOOK_SECRET'),
      });
    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create();
    } catch (e) {
      // 409: another server already follows this streamer. Twitch allows one
      // subscription per streamer and event, and it serves every server.
      if (!/→ 409\b/.test((e as Error).message)) throw e;
      const same = (await this.helix.listEventSubSubscriptions()).find(
        (r) =>
          r.type === type &&
          r.transport.callback === this.callbackUrl() &&
          r.condition.broadcaster_user_id === stream.platformUserId,
      );
      if (!same) throw e;
      if (same.status === 'enabled' || same.status.startsWith('webhook_callback_verification_pending')) {
        created = same;
      } else {
        await this.helix.deleteEventSubSubscription(same.id);
        created = await create();
      }
    }
    row.platformSubscriptionId = created.id;
    await this.platformSubRepo.save(row);
    this.logger.log(
      `Created ${type} for ${stream.platformUsername}: ${created.id} (status ${created.status})`,
    );
  }

  // ── Helpers ──────────────────────────────────────────────

  webhookConfigured(): boolean {
    return Boolean(
      this.config.get<string>('TWITCH_WEBHOOK_CALLBACK_URL') &&
        this.config.get<string>('TWITCH_WEBHOOK_SECRET'),
    );
  }

  getStatus(): {
    configured: boolean;
    webhookConfigured: boolean;
    callbackUrl: string | null;
  } {
    return {
      configured: this.tokens.isConfigured(),
      webhookConfigured: this.webhookConfigured(),
      callbackUrl: this.config.get<string>('TWITCH_WEBHOOK_CALLBACK_URL') ?? null,
    };
  }

  private callbackUrl(): string {
    return this.config.getOrThrow<string>('TWITCH_WEBHOOK_CALLBACK_URL');
  }
}
