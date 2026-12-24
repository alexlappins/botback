import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Client, type Guild } from 'discord.js';
import { In } from 'typeorm';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';
import { limitsFor } from '../premium/plan-limits';
import type { TikTokSettings } from './entities/tiktok.entities';
import { DEFAULT_COUNTER, DEFAULT_LIVE_TEMPLATE, DEFAULT_TEMPLATE, type PreviewKind, TikTokService } from './tiktok.service';

const PREVIEWS: PreviewKind[] = ['video', 'views', 'followers', 'recap', 'live'];

function settingsDto(s: TikTokSettings) {
  return {
    enabled: s.enabled,
    channelId: s.channelId,
    ping: s.ping,
    pingRoleId: s.pingRoleId,
    template: s.template ?? DEFAULT_TEMPLATE,
    look: s.look,
    pulse: s.pulse,
    milestones: s.milestones,
    recap: s.recap,
    counterEnabled: s.counterEnabled,
    counterFormat: s.counterFormat ?? DEFAULT_COUNTER,
    liveUsername: s.liveUsername ?? '',
    liveChannelId: s.liveChannelId,
    liveTemplate: s.liveTemplate ?? DEFAULT_LIVE_TEMPLATE,
    liveHours: s.liveHours,
  };
}

/** Dashboard API of the TikTok page. */
@Controller('api/guilds/:guildId/tiktok')
@UseGuards(SessionGuard, CustomerGuard)
export class TikTokController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly tt: TikTokService,
    private readonly guilds: GuildsService,
  ) {}

  private async guild(guildId: string, req: Request): Promise<{ guild: Guild; user: SessionUser }> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) throw new UnauthorizedException('No access to this guild');
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new NotFoundException('The bot is not on this server');
    return { guild, user };
  }

  private async payload(guild: Guild) {
    const [links, s, premium, lives, posts] = await Promise.all([
      this.tt.guildLinks(guild.id),
      this.tt.settings(guild.id),
      this.tt.premium.isPremium(guild.id),
      this.tt.activeLives(guild.id),
      this.tt.posts.find({ where: { guildId: guild.id }, order: { publishedAt: 'DESC' }, take: 8 }),
    ]);
    const accs = links.length ? await this.tt.accounts.find({ where: { openId: In(links.map((l) => l.openId)) } }) : [];
    const limit = limitsFor(premium).tiktokAccounts;
    return {
      configured: this.tt.api.openFor(guild.id),
      premium,
      limit,
      lastError: s.lastError,
      settings: settingsDto(s),
      accounts: links.flatMap((l, i) => {
        const a = accs.find((x) => x.openId === l.openId);
        if (!a) return [];
        return [
          {
            id: l.id,
            username: a.username,
            displayName: a.displayName,
            avatarUrl: a.avatarUrl,
            followers: a.followers,
            likes: Number(a.likes),
            videoCount: a.videoCount,
            status: a.status,
            paused: i >= limit,
            byInvite: l.byInvite,
            checkedAt: a.checkedAt,
          },
        ];
      }),
      lives: lives.map((l) => ({ id: l.id, username: l.username, startedAt: l.startedAt, endsAt: l.endsAt })),
      posts: posts.map((p) => ({ id: p.id, title: p.title, url: p.shareUrl, views: Number(p.views), publishedAt: p.publishedAt, history: p.history })),
    };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async get(@Param('guildId') guildId: string, @Req() req: Request) {
    return this.payload((await this.guild(guildId, req)).guild);
  }

  @Put()
  async save(@Param('guildId') guildId: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    await this.tt.save(guild, body ?? {});
    return this.payload(guild);
  }

  @Get('connect')
  async connect(@Param('guildId') guildId: string, @Req() req: Request, @Res() res: Response) {
    const { user } = await this.guild(guildId, req);
    if (!this.tt.api.openFor(guildId)) return res.redirect(`${this.tt.frontend()}/tiktok?tt=off`);
    const { state, nonce } = this.tt.makeState({ g: guildId, u: user.id });
    setNonce(res, nonce);
    return res.redirect(this.tt.api.authorizeUrl(state));
  }

  @Post('invite')
  async invite(@Param('guildId') guildId: string, @Req() req: Request) {
    const { user } = await this.guild(guildId, req);
    if (!this.tt.api.openFor(guildId)) throw new BadRequestException('TikTok connection is not available yet.');
    return this.tt.createInvite(guildId, user.id);
  }

  @Delete('accounts/:id')
  async disconnect(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    await this.tt.disconnect(guildId, id);
    return this.payload(guild);
  }

  @Get('preview/:kind')
  async preview(@Param('guildId') guildId: string, @Param('kind') kind: string, @Req() req: Request, @Res() res: Response) {
    await this.guild(guildId, req);
    if (!PREVIEWS.includes(kind as PreviewKind)) throw new NotFoundException();
    const { png, sample } = await this.tt.preview(guildId, kind as PreviewKind).catch(() => {
      throw new BadRequestException('Failed to render preview');
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Sample', sample ? '1' : '0');
    res.end(png);
  }

  @Post('test')
  async test(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.tt.test((await this.guild(guildId, req)).guild);
    return { ok: true };
  }

  @Post('live')
  async live(@Param('guildId') guildId: string, @Body() body: { title?: unknown }, @Req() req: Request) {
    const { guild, user } = await this.guild(guildId, req);
    await this.tt.startLive(guild, user.id, { title: typeof body?.title === 'string' ? body.title : null });
    return this.payload(guild);
  }

  @Delete('live/:id')
  async endLive(@Param('guildId') guildId: string, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const { guild } = await this.guild(guildId, req);
    const row = (await this.tt.activeLives(guildId)).find((l) => l.id === id);
    if (row) await this.tt.endLive(row);
    return this.payload(guild);
  }
}

const COOKIE = 'tt_oauth';
function setNonce(res: Response, nonce: string): void {
  res.cookie(COOKIE, nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' || (process.env.PUBLIC_BASE_URL ?? '').startsWith('https'),
    sameSite: 'lax',
    maxAge: 15 * 60_000,
    path: '/api/tiktok',
  });
}
function readNonce(req: Request): string | null {
  return new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1] ?? null;
}

/** Part without a dashboard session: the OAuth return and the page a teammate opens from an invite. */
@Controller('api/tiktok')
export class TikTokPublicController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly tt: TikTokService,
  ) {}

  @Get('oauth/callback')
  async callback(@Query('code') code: unknown, @Query('state') state: unknown, @Req() req: Request, @Res() res: Response) {
    const s = this.tt.readState(state, readNonce(req));
    res.clearCookie(COOKIE, { path: '/api/tiktok' });
    const back = (r: string): void => res.redirect(s?.t ? `${this.tt.frontend()}/connect/tiktok/done?r=${r}` : `${this.tt.frontend()}/tiktok?tt=${r}`);
    if (!s) return back('expired');
    if (typeof code !== 'string' || !code) return back('cancelled');
    if (s.u) {
      // Started in the dashboard: the same person must still be signed in.
      const user = (req as Request & { user?: SessionUser }).user;
      if (user?.id !== s.u) return back('expired');
    } else if (!s.t || !(await this.tt.claimInvite(s.t))) return back('expired');
    try {
      await this.tt.connect(s.g, code, Boolean(s.t));
      return back('ok');
    } catch (e) {
      if (s.t) await this.tt.releaseInvite(s.t).catch(() => null);
      const m = (e as Error).message;
      return back(m === 'scopes' || m === 'limit' ? m : 'error');
    }
  }

  @Get('invites/:token')
  @Header('Cache-Control', 'no-store')
  async invite(@Param('token') token: string) {
    const inv = await this.tt.validInvite(token);
    const guild = inv ? this.client.guilds.cache.get(inv.guildId) : null;
    if (!guild) throw new NotFoundException('This link has expired or was already used.');
    return { server: guild.name, icon: guild.iconURL({ extension: 'png', size: 128 }) };
  }

  @Get('invites/:token/start')
  async start(@Param('token') token: string, @Res() res: Response) {
    const inv = await this.tt.validInvite(token);
    if (!inv || !this.tt.api.openFor(inv.guildId)) return res.redirect(`${this.tt.frontend()}/connect/tiktok/done?r=expired`);
    const { state, nonce } = this.tt.makeState({ g: inv.guildId, t: inv.token });
    setNonce(res, nonce);
    return res.redirect(this.tt.api.authorizeUrl(state));
  }
}
