import { ArgumentsHost, Catch, HttpException, HttpStatus } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request } from 'express';

import { BotEventsService } from './bot-events.service';
import { ErrorGroupsService } from './logs/error-groups.service';

/**
 * Records server-side failures into the dashboard feed, then hands the request
 * back to Nest's default handling — the response shape clients see is
 * unchanged. Only 5xx is recorded: 4xx is the caller's mistake, not an incident.
 */
@Catch()
export class ErrorEventFilter extends BaseExceptionFilter {
  constructor(
    private readonly events: BotEventsService,
    private readonly errorGroups: ErrorGroupsService,
  ) {
    super();
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    if (status >= 500) {
      const req = host.switchToHttp().getRequest<Request & { user?: { id?: string } }>();
      const err = exception as Error;
      void this.errorGroups.record({
        type: err?.name ?? 'Error',
        module: moduleOf(req?.route?.path ?? req?.path ?? 'unknown'),
        message: err?.message ?? 'Unknown error',
        stack: err?.stack ?? null,
      });
      void this.events.record({
        kind: 'error',
        userId: req?.user?.id ?? null,
        meta: {
          type: err?.name ?? 'Error',
          // The route, not the concrete URL — that is what groups usefully.
          module: moduleOf(req?.route?.path ?? req?.path ?? 'unknown'),
          message: err?.message?.slice(0, 500) ?? null,
          status,
          path: req?.path ?? null,
        },
      });
    }
    super.catch(exception, host);
  }
}

/** `/api/guilds/:id/twitch/...` → `twitch`; keeps grouping stable. */
function moduleOf(path: string): string {
  const parts = path.split('/').filter(Boolean);
  const apiIdx = parts.indexOf('api');
  const rest = apiIdx >= 0 ? parts.slice(apiIdx + 1) : parts;
  const named = rest.filter((p) => !p.startsWith(':') && p !== 'guilds');
  return named[named.length - 1] ?? named[0] ?? 'unknown';
}
