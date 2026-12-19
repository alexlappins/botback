import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Client, TextChannel } from 'discord.js';
import type Stripe from 'stripe';
import { In, Repository } from 'typeorm';

import { GuildSubscription } from '../premium/entities/guild-subscription.entity';
import { PremiumPayment } from '../premium/entities/premium-payment.entity';
import { PremiumService } from '../premium/premium.service';
import { StripeService } from '../premium/stripe.service';
import { ServerTemplate } from '../server-templates/entities/server-template.entity';
import { UserTemplateAccess } from '../server-templates/entities/user-template-access.entity';
import {
  CUSTOM_ORDER_STATUSES,
  CustomOrder,
  type CustomOrderBrief,
  type CustomOrderGraphics,
  type CustomOrderStatus,
} from './entities/custom-order.entity';
import { Purchase } from './entities/purchase.entity';

/** Fixed price for now ($99). Overridable without a deploy via CUSTOM_ORDER_PRICE_CENTS. */
const DEFAULT_PRICE_CENTS = 9900;
/** Premium gifted to the server the order is installed on. */
export const CUSTOM_ORDER_PREMIUM_DAYS = 90;
/** Revision rounds included in the price. */
export const CUSTOM_ORDER_REVISIONS = 1;

const AUDIENCES = ['streamer', 'vtuber', 'gaming', 'community', 'other'];
const GRAPHICS: CustomOrderGraphics[] = ['ours', 'mine', 'mixed'];
const MAX_TEXT = 4000;
const MAX_SHORT = 200;

const clip = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

/** What the client sees — no owner notes. */
export interface ClientOrderView {
  id: string;
  status: CustomOrderStatus;
  brief: CustomOrderBrief | null;
  amount: number;
  currency: string;
  revisionsUsed: number;
  revisionsLeft: number;
  messageToClient: string | null;
  clientNote: string | null;
  purchaseId: string | null;
  guildId: string | null;
  premiumGranted: boolean;
  premiumDays: number;
  /** Who the client talks to on Discord, and where to find us. */
  contact: { username: string | null; invite: string };
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class CustomOrdersService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CustomOrdersService.name);

  constructor(
    @InjectRepository(CustomOrder)
    private readonly orderRepo: Repository<CustomOrder>,
    @InjectRepository(Purchase)
    private readonly purchaseRepo: Repository<Purchase>,
    @InjectRepository(ServerTemplate)
    private readonly templateRepo: Repository<ServerTemplate>,
    @InjectRepository(UserTemplateAccess)
    private readonly accessRepo: Repository<UserTemplateAccess>,
    @InjectRepository(GuildSubscription)
    private readonly subRepo: Repository<GuildSubscription>,
    @InjectRepository(PremiumPayment)
    private readonly paymentRepo: Repository<PremiumPayment>,
    private readonly premium: PremiumService,
    private readonly stripe: StripeService,
    private readonly config: ConfigService,
    @Inject(Client) private readonly client: Client,
  ) {}

  // ── Public info / checkout ─────────────────────────────

  price(): {
    amount: number;
    currency: string;
    premiumDays: number;
    revisions: number;
  } {
    const raw = Number(this.config.get<string>('CUSTOM_ORDER_PRICE_CENTS'));
    const amount =
      Number.isFinite(raw) && raw >= 100
        ? Math.round(raw)
        : DEFAULT_PRICE_CENTS;
    return {
      amount,
      currency: 'USD',
      premiumDays: CUSTOM_ORDER_PREMIUM_DAYS,
      revisions: CUSTOM_ORDER_REVISIONS,
    };
  }

  async checkout(userId: string): Promise<{ url: string }> {
    const p = this.price();
    const frontend = this.config.get<string>('FRONTEND_URL', '');
    const url = await this.stripe.createCustomOrderCheckoutSession({
      userId,
      name: 'Custom Discord server — Level UP',
      price: p.amount,
      currency: p.currency,
      imageUrl: frontend ? `${frontend}/brand/og-1200x630.png` : null,
    });
    return { url };
  }

  /** Webhook (metadata.type=custom_order). Idempotent by payment intent id. */
  async handleCheckoutCompleted(
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const userId = session.metadata?.discord_user_id;
    const paymentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : (session.payment_intent?.id ?? session.id);
    if (!userId) {
      this.logger.warn(
        `custom_order session ${session.id} has no discord_user_id — skipped`,
      );
      return;
    }
    if (
      await this.orderRepo.findOne({ where: { externalPaymentId: paymentId } })
    )
      return;
    const user = await this.client.users.fetch(userId).catch(() => null);
    const order = await this.orderRepo.save(
      this.orderRepo.create({
        userId,
        userName: user?.username ?? null,
        status: 'awaiting_brief',
        revisionsUsed: 0,
        amount: session.amount_total ?? this.price().amount,
        currency: (session.currency ?? 'usd').toUpperCase(),
        externalPaymentId: paymentId,
      }),
    );
    this.logger.log(
      `Custom order paid: ${order.id} by ${userId} (${order.amount} ${order.currency})`,
    );
    await this.notify(
      '🛠️ New custom server order — paid',
      0xffda78,
      order,
      'Waiting for the brief',
    ).catch(() => null);
  }

  // ── Client side ─────────────────────────────────────────

  async mine(userId: string): Promise<ClientOrderView[]> {
    const rows = await this.orderRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    return rows.map((o) => this.toClient(o));
  }

  async getForClient(id: string, userId: string): Promise<ClientOrderView> {
    return this.toClient(await this.own(id, userId));
  }

  /** Servers the client owns where the bot already is — for the "rework my server" picker. */
  ownedGuilds(
    userId: string,
  ): { id: string; name: string; iconUrl: string | null }[] {
    return [...this.client.guilds.cache.values()]
      .filter((g) => g.ownerId === userId)
      .map((g) => ({
        id: g.id,
        name: g.name,
        iconUrl: g.iconURL({ size: 64 }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async submitBrief(
    id: string,
    userId: string,
    raw: Partial<CustomOrderBrief>,
  ): Promise<ClientOrderView> {
    const order = await this.own(id, userId);
    if (order.status !== 'awaiting_brief' && order.status !== 'new') {
      throw new BadRequestException(
        'The brief can no longer be changed — write to support instead',
      );
    }
    const brief = this.cleanBrief(raw, userId);
    const first = order.status === 'awaiting_brief';
    order.brief = brief;
    order.status = 'new';
    order.briefAt = new Date();
    await this.orderRepo.save(order);
    if (first) {
      order.contactDmOk = await this.dmClientContact(order);
      await this.orderRepo.save(order);
    }
    const dmLine =
      order.contactDmOk === false
        ? '\n⚠️ The bot could not DM the client — message them first.'
        : '';
    await this.notify(
      first
        ? '📝 Custom order — brief received'
        : '📝 Custom order — brief updated',
      0xb4a6ff,
      order,
      `${brief.kind === 'existing' ? 'Rework existing server' : 'New server'}: ${brief.serverName}${dmLine}`,
    ).catch(() => null);
    if (first) await this.dmOwner(order).catch(() => null);
    return this.toClient(order);
  }

  async approve(id: string, userId: string): Promise<ClientOrderView> {
    const order = await this.own(id, userId);
    if (order.status !== 'review')
      throw new BadRequestException('Nothing to approve right now');
    order.status = 'in_progress';
    order.clientNote = null;
    order.messageToClient = null;
    await this.orderRepo.save(order);
    await this.notify(
      '✅ Custom order — approved by the client',
      0x8ddac5,
      order,
      'Prepare it for installation',
    ).catch(() => null);
    return this.toClient(order);
  }

  async requestChanges(
    id: string,
    userId: string,
    noteRaw: string,
  ): Promise<ClientOrderView> {
    const order = await this.own(id, userId);
    if (order.status !== 'review')
      throw new BadRequestException(
        'Changes can be requested only while reviewing',
      );
    if (order.revisionsUsed >= CUSTOM_ORDER_REVISIONS)
      throw new BadRequestException('The revision round is already used');
    const note = clip(noteRaw, MAX_TEXT);
    if (!note) throw new BadRequestException('Describe what to change');
    order.status = 'changes';
    order.revisionsUsed += 1;
    order.clientNote = note;
    await this.orderRepo.save(order);
    await this.notify(
      '✏️ Custom order — changes requested',
      0xffb58a,
      order,
      note.slice(0, 1000),
    ).catch(() => null);
    return this.toClient(order);
  }

  // ── Owner side ──────────────────────────────────────────

  async listAll() {
    const rows = await this.orderRepo.find({
      order: { createdAt: 'DESC' },
      take: 300,
    });
    const tplIds = [
      ...new Set(rows.map((r) => r.templateId).filter(Boolean) as string[]),
    ];
    const tpls = tplIds.length
      ? await this.templateRepo.find({ where: { id: In(tplIds) } })
      : [];
    const names = new Map(tpls.map((t) => [t.id, t.name]));
    return rows.map((o) => ({
      ...o,
      templateName: o.templateId ? (names.get(o.templateId) ?? null) : null,
    }));
  }

  async adminUpdate(
    id: string,
    body: {
      status?: string;
      adminNote?: string | null;
      messageToClient?: string | null;
      templateId?: string | null;
    },
  ) {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    if (body.status !== undefined) {
      const s = body.status as CustomOrderStatus;
      if (!CUSTOM_ORDER_STATUSES.includes(s))
        throw new BadRequestException('Unknown status');
      // ready/installed are set by their own actions so the purchase and the gift stay consistent.
      if (s === 'ready' || s === 'installed')
        throw new BadRequestException('Use "Delivered" for this step');
      if (order.status === 'installed')
        throw new BadRequestException('The order is already installed');
      order.status = s;
    }
    if (body.adminNote !== undefined)
      order.adminNote = body.adminNote ? clip(body.adminNote, MAX_TEXT) : null;
    if (body.messageToClient !== undefined) {
      order.messageToClient = body.messageToClient
        ? clip(body.messageToClient, MAX_TEXT)
        : null;
    }
    if (body.templateId !== undefined) {
      if (order.purchaseId)
        throw new BadRequestException(
          'The template is locked once the order is ready to install',
        );
      if (body.templateId) {
        const t = await this.templateRepo.findOne({
          where: { id: body.templateId },
        });
        if (!t) throw new BadRequestException('Template not found');
      }
      order.templateId = body.templateId || null;
    }
    await this.orderRepo.save(order);
    if (body.status === 'review')
      await this.dmClient(order, 'review').catch(() => null);
    return order;
  }

  /**
   * Turns the private template into something the client can install: a
   * zero-price purchase row pinned to the template's latest version plus
   * template access. From here the normal install flow ("My purchases") runs.
   */
  async markReady(id: string) {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.templateId)
      throw new BadRequestException('Attach the template first');
    if (order.status === 'installed')
      throw new BadRequestException('The order is already installed');
    if (order.brief?.kind === 'existing') {
      throw new BadRequestException(
        'Installing onto an existing server is not available yet (stage 3)',
      );
    }
    if (!order.purchaseId) {
      const rows = (await this.purchaseRepo
        .query(
          `SELECT id FROM template_versions WHERE template_id = $1 ORDER BY version DESC LIMIT 1`,
          [order.templateId],
        )
        .catch(() => [])) as { id: string }[];
      const version = rows[0] ?? null;
      const purchase = await this.purchaseRepo.save(
        this.purchaseRepo.create({
          userId: order.userId,
          templateId: order.templateId,
          provider: 'custom_order',
          externalPaymentId: null,
          amount: order.amount,
          currency: order.currency,
          status: 'paid',
          productId: null,
          templateVersionId: version?.id ?? null,
        }),
      );
      order.purchaseId = purchase.id;
      const access = await this.accessRepo.findOne({
        where: { userId: order.userId, templateId: order.templateId },
      });
      if (!access)
        await this.accessRepo.save(
          this.accessRepo.create({
            userId: order.userId,
            templateId: order.templateId,
          }),
        );
    }
    order.status = 'ready';
    await this.orderRepo.save(order);
    await this.dmClient(order, 'ready').catch(() => null);
    return order;
  }

  /**
   * The owner built the server, the client approved it on Discord and now
   * owns it. Checked against Discord itself: the bot must be on the server
   * and its owner must be this client — then the 90-day Premium gift is
   * applied and the order closes.
   */
  async deliver(id: string, guildIdRaw: string) {
    const order = await this.orderRepo.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === 'installed')
      throw new BadRequestException('The order is already delivered');
    if (order.status === 'cancelled')
      throw new BadRequestException('The order is cancelled');
    const guildId = String(guildIdRaw ?? '').trim();
    if (!/^\d{17,20}$/.test(guildId))
      throw new BadRequestException('Paste the server ID (17–20 digits)');
    const guild =
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null));
    if (!guild)
      throw new BadRequestException(
        'The Level UP bot is not on this server — add it first',
      );
    if (guild.ownerId !== order.userId) {
      throw new BadRequestException(
        'The client is not the owner of this server yet — transfer ownership first',
      );
    }
    order.guildId = guildId;
    order.status = 'installed';
    if (!order.premiumGrantedAt) {
      const res = await this.grantPremium(guildId);
      order.premiumGrantedAt = res.granted ? new Date() : null;
      order.premiumNote = res.note;
    }
    await this.orderRepo.save(order);
    await this.notify(
      '🚀 Custom order — delivered',
      0x8ddac5,
      order,
      `${guild.name} · ${order.premiumNote ?? ''}`,
    ).catch(() => null);
    await this.dmClient(order, 'delivered', guild.name).catch(() => null);
    return order;
  }

  /** Install-flow hook: the purchase behind a custom order finished deploying. */
  async onInstalled(purchaseId: string, guildId: string): Promise<void> {
    const order = await this.orderRepo.findOne({ where: { purchaseId } });
    if (!order) return;
    order.guildId = guildId;
    order.status = 'installed';
    if (!order.premiumGrantedAt) {
      const res = await this.grantPremium(guildId);
      order.premiumGrantedAt = res.granted ? new Date() : null;
      order.premiumNote = res.note;
    }
    await this.orderRepo.save(order);
    await this.notify(
      '🚀 Custom order — installed',
      0x8ddac5,
      order,
      order.premiumNote ?? '',
    ).catch(() => null);
  }

  /**
   * 90-day premium gift. A running paid (Stripe) subscription is left alone —
   * overwriting it would break its billing; an active manual grant is extended.
   */
  private async grantPremium(
    guildId: string,
  ): Promise<{ granted: boolean; note: string }> {
    const days = CUSTOM_ORDER_PREMIUM_DAYS;
    const row = await this.subRepo.findOne({ where: { guildId } });
    const now = Date.now();
    const active =
      !!row?.active &&
      (!row.currentPeriodEnd || row.currentPeriodEnd.getTime() > now);
    if (active && row?.provider === 'stripe') {
      return {
        granted: false,
        note: 'Server already has a paid Premium subscription — gift not applied',
      };
    }
    if (active && !row?.currentPeriodEnd) {
      return {
        granted: false,
        note: 'Server already has open-ended Premium — gift not needed',
      };
    }
    const from =
      active && row?.currentPeriodEnd ? row.currentPeriodEnd.getTime() : now;
    const until = new Date(from + days * 86_400_000);
    await this.premium.setPremium(guildId, true, {
      plan: 'premium',
      provider: 'manual',
      currentPeriodEnd: until,
    });
    const guild = this.client.guilds.cache.get(guildId);
    await this.paymentRepo
      .save(
        this.paymentRepo.create({
          guildId,
          guildName: guild?.name ?? null,
          provider: 'manual',
          amount: 0,
          periodEnd: until,
          kind: 'grant',
          adminName: 'custom-order',
        }),
      )
      .catch(() => null);
    return {
      granted: true,
      note: `Premium ${days} days until ${until.toISOString().slice(0, 10)}`,
    };
  }

  // ── helpers ─────────────────────────────────────────────

  private async own(id: string, userId: string): Promise<CustomOrder> {
    const order = await this.orderRepo
      .findOne({ where: { id } })
      .catch(() => null);
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId !== userId) throw new ForbiddenException('Not your order');
    return order;
  }

  private cleanBrief(
    raw: Partial<CustomOrderBrief>,
    userId: string,
  ): CustomOrderBrief {
    const kind = raw?.kind === 'existing' ? 'existing' : 'new';
    const serverName = clip(raw?.serverName, 100);
    const description = clip(raw?.description, MAX_TEXT);
    if (!serverName) throw new BadRequestException('Server name is required');
    if (description.length < 20)
      throw new BadRequestException('Describe the server in a few sentences');
    let existingGuildId: string | null = null;
    let existingGuildName: string | null = null;
    if (kind === 'existing') {
      const id = clip(raw?.existingGuildId, 32);
      const guild = id ? this.client.guilds.cache.get(id) : null;
      if (!guild || guild.ownerId !== userId) {
        throw new BadRequestException(
          'Pick one of your servers where Level UP is added',
        );
      }
      existingGuildId = guild.id;
      existingGuildName = guild.name;
    }
    const files = Array.isArray(raw?.files)
      ? raw.files
          .filter(
            (f): f is string => typeof f === 'string' && /^https:\/\//.test(f),
          )
          .slice(0, 20)
      : [];
    const features = Array.isArray(raw?.features)
      ? raw.features
          .map((f) => clip(f, 60))
          .filter(Boolean)
          .slice(0, 30)
      : [];
    return {
      kind,
      serverName,
      existingGuildId,
      existingGuildName,
      audience: AUDIENCES.includes(raw?.audience as string)
        ? (raw.audience as string)
        : 'other',
      theme: clip(raw?.theme, MAX_SHORT),
      description,
      features,
      references: clip(raw?.references, MAX_TEXT),
      graphics: GRAPHICS.includes(raw?.graphics as CustomOrderGraphics)
        ? (raw.graphics as CustomOrderGraphics)
        : 'ours',
      files,
      language: clip(raw?.language, 40) || 'English',
      contact: clip(raw?.contact, MAX_SHORT),
    };
  }

  private toClient(o: CustomOrder): ClientOrderView {
    return {
      id: o.id,
      status: o.status,
      brief: o.brief,
      amount: o.amount,
      currency: o.currency,
      revisionsUsed: o.revisionsUsed,
      revisionsLeft: Math.max(0, CUSTOM_ORDER_REVISIONS - o.revisionsUsed),
      messageToClient: o.messageToClient,
      clientNote: o.clientNote,
      purchaseId: o.purchaseId,
      guildId: o.guildId,
      premiumGranted: !!o.premiumGrantedAt,
      premiumDays: CUSTOM_ORDER_PREMIUM_DAYS,
      contact: { username: this.contactName, invite: this.supportInvite() },
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
    };
  }

  /** Owner's private sales channel (same one shop sales use). */
  private async notify(
    title: string,
    color: number,
    order: CustomOrder,
    detail: string,
  ): Promise<void> {
    const channelId = this.config.get<string>('SHOP_SALES_CHANNEL_ID');
    if (!channelId) return;
    const channel =
      this.client.channels.cache.get(channelId) ??
      (await this.client.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) return;
    const frontend = this.config.get<string>('FRONTEND_URL', '');
    await (channel as TextChannel).send({
      embeds: [
        {
          title,
          color,
          description: detail ? detail.slice(0, 1500) : undefined,
          fields: [
            {
              name: 'Client',
              value: `${order.userName ?? order.userId} (${order.userId})`,
              inline: true,
            },
            {
              name: 'Order',
              value: frontend
                ? `[open](${frontend}/admin/custom-orders)`
                : order.id,
              inline: true,
            },
          ],
          timestamp: new Date().toISOString(),
        },
      ],
    });
  }

  /** Discord ID of the person clients talk to (Mike). */
  private get contactId(): string {
    return (
      this.config.get<string>('CUSTOM_ORDER_CONTACT_ID') ??
      (this.config.get<string>('ADMIN_DISCORD_IDS') ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)[0] ??
      ''
    );
  }

  private contactName: string | null = null;

  private supportInvite(): string {
    return this.config.get<string>(
      'SUPPORT_INVITE_URL',
      'https://discord.gg/c55pxXKAtp',
    );
  }

  /** Resolves the contact's Discord username once, for the order page. */
  async onApplicationBootstrap(): Promise<void> {
    const id = this.contactId;
    if (!id) return;
    const run = async () => {
      const u = await this.client.users.fetch(id).catch(() => null);
      if (u) this.contactName = u.username;
    };
    if (this.client.isReady()) await run();
    else this.client.once('ready', () => void run());
  }

  /**
   * First message after the brief: who will contact them and where. Returns
   * whether it was delivered (bots can only DM users they share a server
   * with, and only if the user allows DMs).
   */
  private async dmClientContact(order: CustomOrder): Promise<boolean> {
    const user = await this.client.users.fetch(order.userId).catch(() => null);
    if (!user) return false;
    const who = this.contactName ? `**${this.contactName}**` : 'our team';
    const text =
      `✨ Thanks! We got the brief for **${order.brief?.serverName ?? 'your server'}**.\n` +
      `${who} will message you here on Discord to talk it through. ` +
      `You'll see the server live before it's yours.\n` +
      `Support server: ${this.supportInvite()}`;
    return user
      .send(text)
      .then(() => true)
      .catch(() => false);
  }

  /** Heads-up to the contact person with a link to the order. */
  private async dmOwner(order: CustomOrder): Promise<void> {
    const id = this.contactId;
    if (!id) return;
    const user = await this.client.users.fetch(id).catch(() => null);
    if (!user) return;
    const frontend = this.config.get<string>('FRONTEND_URL', '');
    const reach =
      order.contactDmOk === false
        ? `⚠️ The bot couldn't DM them — add <@${order.userId}> as a friend and message first.`
        : `The bot told them you'll message them. Client: <@${order.userId}>`;
    await user
      .send(
        `📝 New custom order: **${order.brief?.serverName ?? ''}** from ${order.userName ?? order.userId}.\n${reach}\n${frontend}/admin/custom-orders`,
      )
      .catch(() => null);
  }

  /** Best-effort DM to the client at the end of the order. */
  private async dmClient(
    order: CustomOrder,
    kind: 'review' | 'ready' | 'delivered',
    guildName?: string,
  ): Promise<void> {
    const user = await this.client.users.fetch(order.userId).catch(() => null);
    if (!user) return;
    const frontend = this.config.get<string>('FRONTEND_URL', '');
    const text =
      kind === 'delivered'
        ? `🎉 **${guildName ?? order.brief?.serverName ?? 'Your server'}** is all yours! Premium is on for ${CUSTOM_ORDER_PREMIUM_DAYS} days. Set everything up further in the dashboard: ${frontend}/dashboard`
        : kind === 'review'
          ? `✨ Your custom server **${order.brief?.serverName ?? ''}** is ready for you to look at — check your Discord messages for the invite.`
          : `🚀 Your custom server **${order.brief?.serverName ?? ''}** is ready to install!\nOpen ${frontend}/purchases and press **Install**.`;
    await user.send(text).catch(() => null);
  }
}
