import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { generateSecret, generateURI, verifySync } from 'otplib';
import { Repository } from 'typeorm';

import { DevUser, type DevRole } from './entities/dev-user.entity';
import { decryptSecret, encryptSecret } from './secret-crypto';

/** Roles that may perform each capability (ТЗ §1). */
const CAPABILITIES = {
  finances: ['owner', 'marketer'],
  premiumGrant: ['owner'],
  dataDelete: ['owner'],
  manageDevUsers: ['owner'],
  userData: ['owner', 'admin', 'support'],
  impersonateWrite: ['owner', 'admin'],
  impersonateRead: ['owner', 'admin', 'support'],
  write: ['owner', 'admin'],
} as const satisfies Record<string, readonly DevRole[]>;

export type DevCapability = keyof typeof CAPABILITIES;

/** Session fields the dev panel adds on top of the Discord OAuth session. */
export interface DevSession {
  totpVerifiedAt?: number;
  impersonation?: { guildId: string; userId: string; write: boolean; startedAt: number };
}

/** How long a passed TOTP check keeps the panel unlocked. */
const TOTP_SESSION_MS = 12 * 60 * 60 * 1000;

@Injectable()
export class DevAccessService {
  private readonly logger = new Logger(DevAccessService.name);

  constructor(
    @InjectRepository(DevUser)
    private readonly repo: Repository<DevUser>,
    private readonly config: ConfigService,
  ) {}

  /**
   * Whitelist lookup with a bootstrap path: ids in ADMIN_DISCORD_IDS become
   * owners on first sight. Without this, moving the whitelist into the DB
   * would lock everyone out of a panel that manages the whitelist.
   */
  async find(discordId: string): Promise<DevUser | null> {
    const row = await this.repo.findOne({ where: { discordId } });
    if (row) return row.enabled ? row : null;

    const bootstrap = (this.config.get<string>('ADMIN_DISCORD_IDS') ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (!bootstrap.includes(discordId)) return null;

    this.logger.log(`Bootstrapping dev owner ${discordId} from ADMIN_DISCORD_IDS`);
    return this.repo.save(
      this.repo.create({
        discordId,
        role: 'owner',
        enabled: true,
        totpEnabled: false,
        totpSecretEnc: null,
        addedBy: 'bootstrap',
        displayName: null,
        lastLoginAt: null,
      }),
    );
  }

  can(role: DevRole, capability: DevCapability): boolean {
    return (CAPABILITIES[capability] as readonly DevRole[]).includes(role);
  }

  list(): Promise<DevUser[]> {
    return this.repo.find({ order: { createdAt: 'ASC' } });
  }

  async upsert(patch: {
    discordId: string;
    role: DevRole;
    displayName?: string | null;
    enabled?: boolean;
    addedBy: string;
  }): Promise<DevUser> {
    const existing = await this.repo.findOne({ where: { discordId: patch.discordId } });
    const row =
      existing ??
      this.repo.create({
        discordId: patch.discordId,
        totpEnabled: false,
        totpSecretEnc: null,
        lastLoginAt: null,
        addedBy: patch.addedBy,
      });
    row.role = patch.role;
    if (patch.displayName !== undefined) row.displayName = patch.displayName;
    if (patch.enabled !== undefined) row.enabled = patch.enabled;
    return this.repo.save(row);
  }

  async remove(discordId: string): Promise<void> {
    await this.repo.delete({ discordId });
  }

  // ── TOTP ────────────────────────────────────────────────

  /** Fresh secret + otpauth:// URI. Not enabled until a code is confirmed. */
  async beginTotpSetup(user: DevUser): Promise<{ secret: string; otpauth: string }> {
    const secret = generateSecret();
    user.totpSecretEnc = encryptSecret(secret);
    user.totpEnabled = false;
    await this.repo.save(user);
    const label = user.displayName || user.discordId;
    return { secret, otpauth: generateURI({ issuer: 'LVL UP Dev', label, secret }) };
  }

  /** Confirm setup (enables 2FA) or check a login code. */
  async verifyTotp(user: DevUser, token: string): Promise<boolean> {
    if (!user.totpSecretEnc) return false;
    let ok = false;
    try {
      // ±30s tolerance covers ordinary phone clock drift without widening the
      // window enough to matter for replay.
      ok = verifySync({
        token: token.replace(/\s/g, ''),
        secret: decryptSecret(user.totpSecretEnc),
        epochTolerance: 30,
      }).valid;
    } catch (e) {
      this.logger.warn(`TOTP verify failed for ${user.discordId}: ${(e as Error).message}`);
      return false;
    }
    if (ok && !user.totpEnabled) {
      user.totpEnabled = true;
      await this.repo.save(user);
    }
    if (ok) {
      user.lastLoginAt = new Date();
      await this.repo.save(user);
    }
    return ok;
  }

  async resetTotp(discordId: string): Promise<void> {
    await this.repo.update({ discordId }, { totpSecretEnc: null, totpEnabled: false });
  }

  /** A TOTP check is valid for TOTP_SESSION_MS, then the panel re-locks. */
  isSessionFresh(session: DevSession | undefined): boolean {
    const at = session?.totpVerifiedAt ?? 0;
    return at > 0 && Date.now() - at < TOTP_SESSION_MS;
  }
}
