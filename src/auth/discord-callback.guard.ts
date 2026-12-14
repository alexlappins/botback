import { ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';

/**
 * Guard for the OAuth callback. Discord's one-time `code` is rejected when the
 * callback URL is opened twice (refresh, back button, a slow double redirect) or
 * after it expires. That used to surface as a 500 "TokenError: Invalid code";
 * the visitor did nothing wrong, so send them back to sign in again instead.
 */
@Injectable()
export class DiscordCallbackGuard extends AuthGuard('discord') {
  private readonly logger = new Logger(DiscordCallbackGuard.name);

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return (await super.canActivate(context)) as boolean;
    } catch (e) {
      const res = context.switchToHttp().getResponse<Response>();
      this.logger.warn(`OAuth callback rejected: ${(e as Error)?.message ?? e}`);
      if (!res.headersSent) {
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
        res.redirect(`${frontendUrl}/login?error=login_expired`);
      }
      return false;
    }
  }
}
