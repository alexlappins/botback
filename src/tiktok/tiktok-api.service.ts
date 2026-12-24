import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Everything the module reads: profile, handle, counters, public videos. Nothing is ever written to TikTok. */
export const TIKTOK_SCOPES = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list'];

export interface TikTokTokens {
  openId: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: string[];
}
export interface TikTokUser {
  openId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  followers: number;
  likes: number;
  videoCount: number;
}
export interface TikTokVideo {
  id: string;
  createTime: number;
  title: string;
  coverUrl: string | null;
  shareUrl: string;
  duration: number;
  views: number;
  likes: number;
  comments: number;
  shares: number;
}

/** `auth` = TikTok says the permission is gone; anything else is temporary and must not disconnect anyone. */
export class TikTokApiError extends Error {
  constructor(
    message: string,
    readonly auth: boolean,
  ) {
    super(message);
  }
}

const VIDEO_FIELDS = 'id,create_time,title,video_description,cover_image_url,share_url,duration,view_count,like_count,comment_count,share_count';
const USER_FIELDS = 'open_id,username,display_name,avatar_url,follower_count,likes_count,video_count';
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);

/** Thin client of TikTok API v2 (Login Kit + Display API). */
@Injectable()
export class TikTokApiService {
  constructor(private readonly config: ConfigService) {}

  private get key(): string {
    return this.config.get<string>('TIKTOK_CLIENT_KEY', '');
  }
  private get secret(): string {
    return this.config.get<string>('TIKTOK_CLIENT_SECRET', '');
  }
  private get base(): string {
    return this.config.get<string>('TIKTOK_API_BASE', 'https://open.tiktokapis.com');
  }
  get stateKey(): string {
    return this.secret;
  }

  /** Without keys the page works, only "Connect" is hidden. */
  configured(): boolean {
    return Boolean(this.key && this.secret && this.config.get<string>('TWITCH_TOKEN_KEY'));
  }

  /**
   * Until TikTok approves the app only our own test accounts can sign in, so
   * TIKTOK_TEST_GUILDS (server ids, comma separated) keeps "Connect" off everywhere else.
   * Remove the variable once the app is approved.
   */
  openFor(guildId: string): boolean {
    const only = this.config.get<string>('TIKTOK_TEST_GUILDS', '').split(',').map((x) => x.trim()).filter(Boolean);
    return this.configured() && (!only.length || only.includes(guildId));
  }

  redirectUri(): string {
    return `${this.config.get<string>('PUBLIC_BASE_URL', '').replace(/\/$/, '')}/api/tiktok/oauth/callback`;
  }

  authorizeUrl(state: string): string {
    const qs = new URLSearchParams({
      client_key: this.key,
      scope: TIKTOK_SCOPES.join(','),
      response_type: 'code',
      redirect_uri: this.redirectUri(),
      state,
    });
    return `https://www.tiktok.com/v2/auth/authorize/?${qs}`;
  }

  private async token(form: Record<string, string>): Promise<TikTokTokens> {
    const res = await fetch(`${this.base}/v2/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: this.key, client_secret: this.secret, ...form }),
      signal: AbortSignal.timeout(15_000),
    });
    const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || b.error || !b.access_token) {
      const code = typeof b.error === 'string' ? b.error : `http_${res.status}`;
      throw new TikTokApiError(`TikTok token: ${code}`, code === 'invalid_grant');
    }
    return {
      openId: String(b.open_id),
      accessToken: String(b.access_token),
      refreshToken: String(b.refresh_token),
      expiresIn: num(b.expires_in) || 86_400,
      scopes: String(b.scope ?? '')
        .split(/[,\s]+/)
        .filter(Boolean),
    };
  }

  exchange(code: string): Promise<TikTokTokens> {
    return this.token({ code, grant_type: 'authorization_code', redirect_uri: this.redirectUri() });
  }
  refresh(refreshToken: string): Promise<TikTokTokens> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  async revoke(accessToken: string): Promise<void> {
    await fetch(`${this.base}/v2/oauth/revoke/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: this.key, client_secret: this.secret, token: accessToken }),
      signal: AbortSignal.timeout(15_000),
    });
  }

  private async call(path: string, accessToken: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const b = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: { code?: string } };
    const code = b.error?.code ?? (res.ok ? 'ok' : `http_${res.status}`);
    if (code !== 'ok') throw new TikTokApiError(`TikTok ${path.split('?')[0]}: ${code}`, code === 'access_token_invalid');
    return b.data ?? {};
  }

  async user(accessToken: string): Promise<TikTokUser> {
    const d = await this.call(`/v2/user/info/?fields=${USER_FIELDS}`, accessToken);
    const u = (d.user ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    return {
      openId: str(u.open_id),
      username: str(u.username).slice(0, 64),
      displayName: str(u.display_name).slice(0, 100),
      avatarUrl: str(u.avatar_url) || null,
      followers: num(u.follower_count),
      likes: num(u.likes_count),
      videoCount: num(u.video_count),
    };
  }

  /** The 20 newest public videos with their current numbers and fresh cover links. */
  async videos(accessToken: string): Promise<TikTokVideo[]> {
    const d = await this.call(`/v2/video/list/?fields=${VIDEO_FIELDS}`, accessToken, { max_count: 20 });
    const list = Array.isArray(d.videos) ? (d.videos as Record<string, unknown>[]) : [];
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    return list
      .filter((v) => v.id && v.create_time)
      .map((v) => ({
        id: String(v.id as string),
        createTime: num(v.create_time),
        title: (str(v.title) || str(v.video_description)).slice(0, 300),
        coverUrl: str(v.cover_image_url) || null,
        shareUrl: str(v.share_url),
        duration: num(v.duration),
        views: num(v.view_count),
        likes: num(v.like_count),
        comments: num(v.comment_count),
        shares: num(v.share_count),
      }));
  }
}
