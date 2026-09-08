import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { GoodbyeConfig } from './goodbye-config.entity';
import type {
  AvatarConfig,
  ImageTextBlock,
  UsernameConfig,
} from '../image-config.types';

/**
 * One goodbye message variant. Each variant is a full message — text plus its
 * own image (avatar, text overlay, background). The parent GoodbyeConfig only
 * carries delivery settings (channel).
 */
@Entity('goodbye_templates')
@Index(['configId'])
export class GoodbyeTemplate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'config_id', type: 'uuid' })
  configId: string;

  @ManyToOne(() => GoodbyeConfig, (c) => c.templates, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'config_id' })
  config: GoodbyeConfig;

  @Column({ type: 'text' })
  text: string;

  @Column({ name: 'order_index', type: 'int', default: 0 })
  orderIndex: number;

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
}
