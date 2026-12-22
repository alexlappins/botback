import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { TemplateCategory } from './template-category.entity';
import { TemplateCategoryGrant } from './template-category-grant.entity';
import { TemplateChannel } from './template-channel.entity';
import { TemplateEmoji } from './template-emoji.entity';
import { TemplateLogChannel } from './template-log-channel.entity';
import { TemplateMessage } from './template-message.entity';
import { TemplateReactionRole } from './template-reaction-role.entity';
import { TemplateRole } from './template-role.entity';
import { TemplateSticker } from './template-sticker.entity';
import { TemplateWelcomeVariant } from './template-welcome-variant.entity';
import { TemplateGoodbyeVariant } from './template-goodbye-variant.entity';
import type { TemplateModules } from '../template-modules';

@Entity('server_templates')
export class ServerTemplate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ length: 128 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  /** Ссылка на шаблон сервера Discord (опционально). Например: https://discord.new/... */
  @Column({ name: 'discord_template_url', type: 'varchar', length: 512, nullable: true })
  discordTemplateUrl: string | null;

  /** URL иконки сервера (опционально). Бот установит её при развёртывании шаблона. */
  @Column({ name: 'icon_url', type: 'varchar', length: 512, nullable: true })
  iconUrl: string | null;

  /** Включить статистику сервера (категория с 4 каналами-счётчиками) при установке шаблона */
  @Column({ name: 'enable_server_stats', type: 'boolean', default: false })
  enableServerStats: boolean;

  /** Название категории со статистикой (null = дефолт "📊 Статистика сервера") */
  @Column({ name: 'stats_category_name', type: 'varchar', length: 100, nullable: true })
  statsCategoryName: string | null;

  /** Шаблон имени канала "Всего" — `{count}` заменится на число. null = дефолт */
  @Column({ name: 'stats_total_name', type: 'varchar', length: 100, nullable: true })
  statsTotalName: string | null;

  /** Шаблон имени канала "Люди" */
  @Column({ name: 'stats_humans_name', type: 'varchar', length: 100, nullable: true })
  statsHumansName: string | null;

  /** Шаблон имени канала "Боты" */
  @Column({ name: 'stats_bots_name', type: 'varchar', length: 100, nullable: true })
  statsBotsName: string | null;

  /** Шаблон имени канала "В сети" */
  @Column({ name: 'stats_online_name', type: 'varchar', length: 100, nullable: true })
  statsOnlineName: string | null;

  /**
   * Verification: имя категории, которая будет СКРЫТА от выбранной роли.
   * Привязка по имени, не по Discord ID — работает на любом сервере.
   */
  @Column({ name: 'verified_hide_category_name', type: 'varchar', length: 128, nullable: true })
  verifiedHideCategoryName: string | null;

  /** Verification: имя роли, которой выбранная категория и её каналы будут скрыты */
  @Column({ name: 'verified_hide_role_name', type: 'varchar', length: 128, nullable: true })
  verifiedHideRoleName: string | null;

  // ── Welcome (template-level settings) ──
  @Column({ name: 'welcome_enabled', type: 'boolean', default: false })
  welcomeEnabled: boolean;

  /** 'channel' | 'dm' — DM doesn't need a channel name */
  @Column({ name: 'welcome_send_mode', type: 'varchar', length: 16, default: 'channel' })
  welcomeSendMode: 'channel' | 'dm';

  /** Bound to a channel by NAME inside the template. Resolved to ID at install. */
  @Column({ name: 'welcome_channel_name', type: 'varchar', length: 128, nullable: true })
  welcomeChannelName: string | null;

  @Column({ name: 'welcome_returning_enabled', type: 'boolean', default: false })
  welcomeReturningEnabled: boolean;

  // ── Goodbye (template-level settings) ──
  @Column({ name: 'goodbye_enabled', type: 'boolean', default: false })
  goodbyeEnabled: boolean;

  @Column({ name: 'goodbye_channel_name', type: 'varchar', length: 128, nullable: true })
  goodbyeChannelName: string | null;

  // ── Leveling (template-level settings) ──
  // Opt-in switch. The actual leveling config lives in template_leveling_settings
  // + template_tiers + template_role_rewards + template_no_xp_* — those are not
  // mapped here as ORM relations to avoid pulling the leveling module into this
  // entity's import graph. The deploy service fetches them by templateId.
  @Column({ name: 'leveling_enabled', type: 'boolean', default: false })
  levelingEnabled: boolean;

  // ── Server settings applied at install (all opt-in; defaults keep old behaviour) ──
  /** Set the server's default notifications to "only @mentions". */
  @Column({ name: 'notify_mentions_only', type: 'boolean', default: false })
  notifyMentionsOnly: boolean;

  /** Turn off Discord's own "X joined" system messages (the bot greets instead). */
  @Column({ name: 'suppress_system_join', type: 'boolean', default: false })
  suppressSystemJoin: boolean;

  /** Voice channel (by NAME) to register as the server's AFK channel. */
  @Column({ name: 'afk_channel_name', type: 'varchar', length: 128, nullable: true })
  afkChannelName: string | null;

  /** Create a small set of AutoMod rules (spam, mention spam, slurs). */
  @Column({ name: 'automod_preset', type: 'boolean', default: false })
  automodPreset: boolean;

  /**
   * Bot modules set up at install (moderation, tickets, giveaways, custom commands, first goal).
   * Channels and roles are referenced by NAME, like log channels. null = template ships no modules.
   */
  @Column({ type: 'jsonb', nullable: true })
  modules: TemplateModules | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @OneToMany(() => TemplateRole, (r) => r.template)
  roles: TemplateRole[];

  @OneToMany(() => TemplateCategory, (c) => c.template)
  categories: TemplateCategory[];

  @OneToMany(() => TemplateChannel, (c) => c.template)
  channels: TemplateChannel[];

  @OneToMany(() => TemplateMessage, (m) => m.template)
  messages: TemplateMessage[];

  @OneToMany(() => TemplateReactionRole, (r) => r.template)
  reactionRoles: TemplateReactionRole[];

  @OneToMany(() => TemplateLogChannel, (l) => l.template)
  logChannels: TemplateLogChannel[];

  @OneToMany(() => TemplateEmoji, (e) => e.template)
  emojis: TemplateEmoji[];

  @OneToMany(() => TemplateSticker, (s) => s.template)
  stickers: TemplateSticker[];

  @OneToMany(() => TemplateCategoryGrant, (g) => g.template)
  categoryGrants: TemplateCategoryGrant[];

  @OneToMany(() => TemplateWelcomeVariant, (v) => v.template)
  welcomeVariants: TemplateWelcomeVariant[];

  @OneToMany(() => TemplateGoodbyeVariant, (v) => v.template)
  goodbyeVariants: TemplateGoodbyeVariant[];
}
