import { Column, Entity, PrimaryColumn } from 'typeorm';

/** The bot could not post something because a channel does not let it. One row per feature and channel. */
@Entity('delivery_issues')
export class DeliveryIssue {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  @PrimaryColumn({ type: 'varchar', length: 16 })
  kind: string;

  @PrimaryColumn({ name: 'channel_id', type: 'varchar', length: 32 })
  channelId: string;

  @Column({ type: 'int', default: 1 })
  count: number;

  @Column({ name: 'last_at', type: 'timestamptz' })
  lastAt: Date;
}

/** Messages the bot sent to a server about itself, so none is sent twice. */
@Entity('guild_notices')
export class GuildNotice {
  @PrimaryColumn({ name: 'guild_id', type: 'varchar', length: 32 })
  guildId: string;

  /** 'hello' | 'delivery' | 'payment' */
  @PrimaryColumn({ type: 'varchar', length: 16 })
  kind: string;

  @Column({ name: 'sent_at', type: 'timestamptz' })
  sentAt: Date;
}

/** Visits, clicks on "Add to Discord" and installs per day and source. No people, no IPs, no cookies. */
@Entity('site_daily')
export class SiteDaily {
  @PrimaryColumn({ type: 'date' })
  day: string;

  /** 'visit' | 'click' */
  @PrimaryColumn({ type: 'varchar', length: 8 })
  kind: string;

  @PrimaryColumn({ type: 'varchar', length: 40 })
  source: string;

  @PrimaryColumn({ type: 'varchar', length: 80 })
  path: string;

  @Column({ type: 'int', default: 0 })
  count: number;
}
