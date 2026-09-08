import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { WelcomeConfig } from './welcome-config.entity';
import type {
  AvatarConfig,
  ImageTextBlock,
  UsernameConfig,
} from '../image-config.types';

/**
 * One welcome message variant. A WelcomeConfig holds multiple variants,
 * organized into two pools by role:
 *   'new_member' — picked randomly on guildMemberAdd for first-time joiners
 *   'returning_member' — picked when returningMemberEnabled and the user was seen before
 *
 * Each variant is a fully self-contained message: text, image (with avatar
 * and text overlays), buttons. The parent WelcomeConfig only carries
 * delivery settings (channel/DM, returningEnabled toggle).
 */
export type WelcomeVariantRole = 'new_member' | 'returning_member';

@Entity('welcome_templates')
@Index(['configId'])
export class WelcomeTemplate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'config_id', type: 'uuid' })
  configId: string;

  @ManyToOne(() => WelcomeConfig, (c) => c.templates, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'config_id' })
  config: WelcomeConfig;

  @Column({ name: 'role', type: 'varchar', length: 24, default: 'new_member' })
  role: WelcomeVariantRole;

  @Column({ type: 'text' })
  text: string;

  /** Display order within its role pool */
  @Column({ name: 'order_index', type: 'int', default: 0 })
  orderIndex: number;

  // ── Per-variant image config ──
  @Column({ name: 'image_enabled', type: 'boolean', default: false })
  imageEnabled: boolean;

  @Column({ name: 'image_send_mode', type: 'varchar', length: 16, default: 'with_text' })
  imageSendMode: 'with_text' | 'before_text' | 'image_only';

  /**
   * Plain image/GIF attached to the message as a file (ТЗ №2 — welcome image).
   * Separate from the canvas card above: a GIF here animates, because it is
   * sent as-is instead of being rendered into a PNG frame.
   */
  @Column({ name: 'attachment_url', type: 'varchar', length: 1024, nullable: true })
  attachmentUrl: string | null;

  @Column({ name: 'background_image_url', type: 'varchar', length: 1024, nullable: true })
  backgroundImageUrl: string | null;

  @Column({ name: 'background_fill', type: 'varchar', length: 16, nullable: true })
  backgroundFill: string | null;

  @Column({ name: 'avatar_config', type: 'jsonb', nullable: true })
  avatarConfig: AvatarConfig | null;

  @Column({ name: 'username_config', type: 'jsonb', nullable: true })
  usernameConfig: UsernameConfig | null;

  @Column({ name: 'image_text_config', type: 'jsonb', nullable: true })
  imageTextConfig: ImageTextBlock | null;

  /** Up to 3 link buttons attached to this variant's message */
  @Column({ name: 'buttons_config', type: 'jsonb', nullable: true })
  buttonsConfig: { label: string; url: string; emoji?: string | null }[] | null;
}
