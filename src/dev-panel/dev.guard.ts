import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { DevAccessService, type DevCapability, type DevSession } from './dev-access.service';
import type { DevRole, DevUser } from './entities/dev-user.entity';

export const DEV_ROLES_KEY = 'dev:roles';
export const DEV_CAPABILITY_KEY = 'dev:capability';

/** Restrict a handler to specific dev roles. */
export const DevRoles = (...roles: DevRole[]) => SetMetadata(DEV_ROLES_KEY, roles);
/** Restrict a handler to a capability (preferred — keeps the matrix in one place). */
export const RequireCapability = (capability: DevCapability) =>
  SetMetadata(DEV_CAPABILITY_KEY, capability);

/** Request with the resolved dev user attached by the guard. */
export type DevRequest = Request & {
  user?: { id: string; username?: string };
  devUser?: DevUser;
  session?: DevSession & Record<string, unknown>;
};

/**
 * Every /api/dev request is authorised server-side (ТЗ §1): logged in →
 * whitelisted and enabled → 2FA verified in this session → role allows the
 * handler. Hiding buttons in the UI is not access control, so nothing here
 * trusts the client.
 */
@Injectable()
export class DevGuard implements CanActivate {
  constructor(
    private readonly access: DevAccessService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<DevRequest>();
    const sessionUser = req.user;
    if (!sessionUser?.id) throw new UnauthorizedException('Not logged in');

    const devUser = await this.access.find(sessionUser.id);
    if (!devUser) throw new ForbiddenException('Not a dev-panel user');
    req.devUser = devUser;

    // 2FA is mandatory; the enrolment endpoints opt out via @AllowWithoutTotp.
    const skipTotp = this.reflector.getAllAndOverride<boolean>(ALLOW_WITHOUT_TOTP, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!skipTotp) {
      if (!devUser.totpEnabled) throw new ForbiddenException('2fa_setup_required');
      if (!this.access.isSessionFresh(req.session)) throw new ForbiddenException('2fa_required');
    }

    const roles = this.reflector.getAllAndOverride<DevRole[]>(DEV_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (roles?.length && !roles.includes(devUser.role)) {
      throw new ForbiddenException('Insufficient dev role');
    }

    const capability = this.reflector.getAllAndOverride<DevCapability>(DEV_CAPABILITY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (capability && !this.access.can(devUser.role, capability)) {
      throw new ForbiddenException(`Your role cannot: ${capability}`);
    }
    return true;
  }
}

export const ALLOW_WITHOUT_TOTP = 'dev:allowWithoutTotp';
/** Enrolment/verification endpoints — reachable before 2FA is satisfied. */
export const AllowWithoutTotp = () => SetMetadata(ALLOW_WITHOUT_TOTP, true);
