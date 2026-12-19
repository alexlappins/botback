import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Lifecycle of a made-to-order server:
 *  awaiting_brief → (client fills the brief) → new → in_progress → review
 *  → changes (one round) → review → ready (private template + purchase made)
 *  → installed (premium gift granted). `cancelled` is set by the owner only.
 */
export type CustomOrderStatus =
  | 'awaiting_brief'
  | 'new'
  | 'in_progress'
  | 'review'
  | 'changes'
  | 'ready'
  | 'installed'
  | 'cancelled';

export const CUSTOM_ORDER_STATUSES: CustomOrderStatus[] = [
  'awaiting_brief',
  'new',
  'in_progress',
  'review',
  'changes',
  'ready',
  'installed',
  'cancelled',
];

export type CustomOrderKind = 'new' | 'existing';
export type CustomOrderGraphics = 'ours' | 'mine' | 'mixed';

/** What the client tells us about the server. Stored as-is (validated + trimmed). */
export interface CustomOrderBrief {
  kind: CustomOrderKind;
  serverName: string;
  /** Existing-server orders: the guild to rework (the client must own it). */
  existingGuildId: string | null;
  existingGuildName: string | null;
  /** Who the server is for: streamer, vtuber, gaming, community, other. */
  audience: string;
  theme: string;
  /** Full free-form description of the server they want. */
  description: string;
  features: string[];
  references: string;
  graphics: CustomOrderGraphics;
  files: string[];
  /** Language the server's channels and messages should be in. */
  language: string;
  contact: string;
}

@Entity('custom_orders')
@Index('custom_orders_user_idx', ['userId'])
export class CustomOrder {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Discord user id of the buyer. */
  @Column({ name: 'user_id', type: 'varchar', length: 64 })
  userId: string;

  @Column({ name: 'user_name', type: 'varchar', length: 128, nullable: true })
  userName: string | null;

  @Column({ type: 'varchar', length: 24, default: 'awaiting_brief' })
  status: CustomOrderStatus;

  @Column({ type: 'jsonb', nullable: true })
  brief: CustomOrderBrief | null;

  /** Paid amount in CENTS. */
  @Column({ type: 'int', default: 0 })
  amount: number;

  @Column({ type: 'varchar', length: 8, default: 'USD' })
  currency: string;

  /** Stripe payment intent id — makes the webhook idempotent. */
  @Column({
    name: 'external_payment_id',
    type: 'varchar',
    length: 128,
    nullable: true,
    unique: true,
  })
  externalPaymentId: string | null;

  /** Private template built for this order (not listed in the shop). */
  @Column({ name: 'template_id', type: 'uuid', nullable: true })
  templateId: string | null;

  /** Purchase row created when the order is marked ready — drives the install flow. */
  @Column({ name: 'purchase_id', type: 'uuid', nullable: true })
  purchaseId: string | null;

  /** Guild the server was installed on. */
  @Column({ name: 'guild_id', type: 'varchar', length: 32, nullable: true })
  guildId: string | null;

  /** Revision rounds the client has used (limit: 1). */
  @Column({ name: 'revisions_used', type: 'int', default: 0 })
  revisionsUsed: number;

  /** Last revision request from the client. */
  @Column({ name: 'client_note', type: 'text', nullable: true })
  clientNote: string | null;

  /** Message to the client shown on the order page (e.g. "preview ready"). */
  @Column({ name: 'message_to_client', type: 'text', nullable: true })
  messageToClient: string | null;

  /** Private owner notes — never sent to the client. */
  @Column({ name: 'admin_note', type: 'text', nullable: true })
  adminNote: string | null;

  /** When the 90-day premium gift was applied (null = not yet / skipped). */
  @Column({ name: 'premium_granted_at', type: 'timestamptz', nullable: true })
  premiumGrantedAt: Date | null;

  @Column({ name: 'premium_note', type: 'text', nullable: true })
  premiumNote: string | null;

  @Column({ name: 'brief_at', type: 'timestamptz', nullable: true })
  briefAt: Date | null;

  /**
   * Did the bot's "we'll contact you" DM reach the client? Bots can only DM
   * people they share a server with (and who allow DMs), so false means the
   * owner has to reach out first. null = not tried yet.
   */
  @Column({ name: 'contact_dm_ok', type: 'boolean', nullable: true })
  contactDmOk: boolean | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
