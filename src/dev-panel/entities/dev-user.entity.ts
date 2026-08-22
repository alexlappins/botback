import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Dev-panel roles (ТЗ §1):
 *   owner     — everything, including finances, premium grants, data deletion
 *   admin     — everything except role management and data deletion
 *   support   — read-only + read-only impersonation + basic ticket actions
 *   marketer  — analytics, attribution and the shop; finances and user data hidden
 */
export type DevRole = 'owner' | 'admin' | 'support' | 'marketer';

export const DEV_ROLES: DevRole[] = ['owner', 'admin', 'support', 'marketer'];

/**
 * Whitelist of people allowed into /dev. Lives in the DB, not in an env var,
 * so access can be granted or revoked without a deploy (ТЗ §1).
 */
@Entity('dev_users')
export class DevUser {
  /** Discord user id — same identity as the OAuth session. */
  @PrimaryColumn({ name: 'discord_id', type: 'varchar', length: 32 })
  discordId: string;

  @Column({ name: 'display_name', type: 'varchar', length: 128, nullable: true })
  displayName: string | null;

  @Column({ type: 'varchar', length: 16, default: 'support' })
  role: DevRole;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  /** AES-256-GCM encrypted TOTP secret; null until 2FA is set up. */
  @Column({ name: 'totp_secret_enc', type: 'text', nullable: true })
  totpSecretEnc: string | null;

  /** Only true after the first successful code — a half-finished setup can't log in. */
  @Column({ name: 'totp_enabled', type: 'boolean', default: false })
  totpEnabled: boolean;

  @Column({ name: 'last_login_at', type: 'timestamptz', nullable: true })
  lastLoginAt: Date | null;

  @Column({ name: 'added_by', type: 'varchar', length: 32, nullable: true })
  addedBy: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
