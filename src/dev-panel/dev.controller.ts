import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { toDataURL } from 'qrcode';

import { SessionGuard } from '../auth/session.guard';
import { AdminAuditService } from './admin-audit.service';
import { DevAccessService } from './dev-access.service';
import {
  AllowWithoutTotp,
  DevGuard,
  RequireCapability,
  type DevRequest,
} from './dev.guard';
import { DEV_ROLES, type DevRole } from './entities/dev-user.entity';

/**
 * Stage 1 of the dev-panel TZ: identity, roles, 2FA and the audit trail.
 * Feature tabs land in later stages and hang off the same guard.
 */
@Controller('api/dev')
@UseGuards(SessionGuard, DevGuard)
export class DevController {
  constructor(
    private readonly access: DevAccessService,
    private readonly audit: AdminAuditService,
  ) {}

  /** Who am I, what may I do, and is 2FA satisfied right now. */
  @Get('me')
  @AllowWithoutTotp()
  @Header('Cache-Control', 'no-store')
  me(@Req() req: DevRequest) {
    const dev = req.devUser!;
    return {
      discordId: dev.discordId,
      displayName: dev.displayName ?? req.user?.username ?? null,
      role: dev.role,
      totpEnabled: dev.totpEnabled,
      totpVerified: this.access.isSessionFresh(req.session),
      capabilities: {
        finances: this.access.can(dev.role, 'finances'),
        premiumGrant: this.access.can(dev.role, 'premiumGrant'),
        dataDelete: this.access.can(dev.role, 'dataDelete'),
        manageDevUsers: this.access.can(dev.role, 'manageDevUsers'),
        userData: this.access.can(dev.role, 'userData'),
        impersonateWrite: this.access.can(dev.role, 'impersonateWrite'),
        impersonateRead: this.access.can(dev.role, 'impersonateRead'),
        write: this.access.can(dev.role, 'write'),
      },
    };
  }

  // ── 2FA enrolment / unlock ───────────────────────────────

  @Post('2fa/setup')
  @AllowWithoutTotp()
  async setupTotp(@Req() req: DevRequest) {
    const dev = req.devUser!;
    // Re-enrolling an active authenticator would silently lock the user out of
    // their own panel, so an existing secret has to be reset by an owner.
    if (dev.totpEnabled) throw new BadRequestException('2FA is already enabled');
    const { secret, otpauth } = await this.access.beginTotpSetup(dev);
    return { secret, otpauth, qrDataUrl: await toDataURL(otpauth) };
  }

  @Post('2fa/verify')
  @AllowWithoutTotp()
  async verifyTotp(@Req() req: DevRequest, @Body() body: { token?: string }) {
    const dev = req.devUser!;
    const token = body?.token?.toString().trim() ?? '';
    if (!token) throw new BadRequestException('token required');
    const wasEnabled = dev.totpEnabled;
    const ok = await this.access.verifyTotp(dev, token);
    if (!ok) throw new ForbiddenException('Invalid code');
    if (req.session) req.session.totpVerifiedAt = Date.now();
    await this.audit.record(
      req,
      { action: wasEnabled ? 'dev.login' : 'dev.2fa.enabled', objectType: 'dev_user', objectId: dev.discordId },
      { id: dev.discordId, username: dev.displayName ?? undefined, role: dev.role },
    );
    return { ok: true };
  }

  @Post('lock')
  @AllowWithoutTotp()
  lock(@Req() req: DevRequest) {
    if (req.session) req.session.totpVerifiedAt = 0;
    return { ok: true };
  }

  // ── Dev user management (owner only) ─────────────────────

  @Get('users')
  @RequireCapability('manageDevUsers')
  async users() {
    const rows = await this.access.list();
    return rows.map((r) => ({
      discordId: r.discordId,
      displayName: r.displayName,
      role: r.role,
      enabled: r.enabled,
      totpEnabled: r.totpEnabled,
      lastLoginAt: r.lastLoginAt,
      createdAt: r.createdAt,
    }));
  }

  @Post('users')
  @RequireCapability('manageDevUsers')
  async upsertUser(
    @Req() req: DevRequest,
    @Body() body: { discordId?: string; role?: string; displayName?: string; enabled?: boolean },
  ) {
    const discordId = body?.discordId?.toString().trim();
    const role = body?.role as DevRole;
    if (!discordId || !/^\d{5,32}$/.test(discordId)) throw new BadRequestException('Valid discordId required');
    if (!DEV_ROLES.includes(role)) throw new BadRequestException('Unknown role');

    const before = await this.access.find(discordId);
    const saved = await this.access.upsert({
      discordId,
      role,
      displayName: body?.displayName?.toString().slice(0, 128) ?? null,
      enabled: body?.enabled ?? true,
      addedBy: req.devUser!.discordId,
    });
    await this.audit.record(
      req,
      {
        action: before ? 'dev.user.updated' : 'dev.user.added',
        objectType: 'dev_user',
        objectId: discordId,
        objectLabel: saved.displayName,
        before: before ? { role: before.role, enabled: before.enabled } : null,
        after: { role: saved.role, enabled: saved.enabled },
      },
      { id: req.devUser!.discordId, role: req.devUser!.role },
    );
    return saved;
  }

  @Post('users/:id/reset-2fa')
  @RequireCapability('manageDevUsers')
  async reset2fa(@Req() req: DevRequest, @Param('id') id: string) {
    await this.access.resetTotp(id);
    await this.audit.record(req, {
      action: 'dev.user.2fa_reset',
      objectType: 'dev_user',
      objectId: id,
    });
    return { ok: true };
  }

  @Delete('users/:id')
  @RequireCapability('manageDevUsers')
  async removeUser(@Req() req: DevRequest, @Param('id') id: string) {
    // Removing yourself would leave the panel without its last owner.
    if (id === req.devUser!.discordId) throw new BadRequestException('You cannot remove yourself');
    const before = await this.access.find(id);
    await this.access.remove(id);
    await this.audit.record(req, {
      action: 'dev.user.removed',
      objectType: 'dev_user',
      objectId: id,
      before: before ? { role: before.role, enabled: before.enabled } : null,
    });
    return { ok: true };
  }

  // ── Audit log (read-only for everyone) ───────────────────

  @Get('audit')
  @Header('Cache-Control', 'no-store')
  async auditLog(
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('actorId') actorId?: string,
    @Query('action') action?: string,
  ) {
    return this.audit.list({ limit: Number(limit) || 50, before, actorId, action });
  }
}
