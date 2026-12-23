import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createVerify } from 'crypto';

export interface KickChannelInfo {
  userId: string;
  slug: string;
  title: string;
  category: string;
  subscribers: number | null;
  live: boolean;
  viewers: number;
  thumbUrl: string | null;
  startedAt: Date | null;
}
export interface KickHook {
  id: string;
  userId: string;
}

type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => (v && typeof v === 'object' ? (v as Dict) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const id = (v: unknown): string => (typeof v === 'number' || typeof v === 'string' ? String(v) : '');
const http = (v: unknown): string | null => (/^https?:\/\//.test(str(v)) ? str(v) : null);
/** Kick writes "0001-01-01" when there is no time. */
export const kickDate = (v: unknown): Date | null => {
  const t = Date.parse(str(v));
  return Number.isNaN(t) || t < Date.UTC(2022, 0, 1) ? null : new Date(t);
};

export const KICK_EVENT = 'livestream.status.updated';

/** Kick's official public API with an app token: public data only, nobody has to sign in. */
@Injectable()
export class KickApiService {
  private readonly logger = new Logger(KickApiService.name);
  private token: { value: string; until: number } | null = null;
  private pem: { value: string; at: number } | null = null;

  constructor(private readonly config: ConfigService) {}

  configured(): boolean {
    return Boolean(this.config.get<string>('KICK_CLIENT_ID', '') && this.config.get<string>('KICK_CLIENT_SECRET', ''));
  }

  private async appToken(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const res = await fetch(`${this.config.get<string>('KICK_ID_BASE', 'https://id.kick.com')}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.get<string>('KICK_CLIENT_ID', ''),
        client_secret: this.config.get<string>('KICK_CLIENT_SECRET', ''),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const b = obj(await res.json().catch(() => ({})));
    if (!res.ok || !str(b.access_token)) throw new Error(`Kick token: ${res.status}`);
    this.token = { value: str(b.access_token), until: Date.now() + Math.max(60, num(b.expires_in) - 300) * 1000 };
    return this.token.value;
  }

  private async call(method: string, path: string, body?: unknown, again = true): Promise<unknown> {
    const base = this.config.get<string>('KICK_API_BASE', 'https://api.kick.com/public/v1');
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.appToken()}`,
        Accept: 'application/json',
        'User-Agent': UA,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && again) {
      this.token = null;
      return this.call(method, path, body, false);
    }
    if (res.status === 204) return null;
    const j = obj(await res.json().catch(() => ({})));
    if (!res.ok) throw new Error(`Kick ${method} ${path.split('?')[0]}: ${res.status}`);
    return j.data;
  }

  private info(c: Dict): KickChannelInfo {
    const st = obj(c.stream);
    return {
      userId: id(c.broadcaster_user_id),
      slug: str(c.slug).slice(0, 64),
      title: str(c.stream_title).slice(0, 200),
      category: str(obj(c.category).name).slice(0, 120),
      subscribers: c.active_subscribers_count === undefined || c.active_subscribers_count === null ? null : num(c.active_subscribers_count),
      live: st.is_live === true,
      viewers: num(st.viewer_count),
      thumbUrl: http(st.thumbnail),
      startedAt: kickDate(st.start_time),
    };
  }

  async bySlug(slug: string): Promise<KickChannelInfo | null> {
    const list = await this.call('GET', `/channels?${new URLSearchParams({ slug })}`).catch((e: Error) => {
      if (/: 404$/.test(e.message)) return [];
      throw e;
    });
    const c = Array.isArray(list) ? this.info(obj(list[0])) : null;
    return c?.userId ? c : null;
  }

  /** 50 channels per request. A batch that fails is skipped: "no answer" must never look like "offline". */
  async channels(ids: string[]): Promise<KickChannelInfo[]> {
    const out: KickChannelInfo[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      try {
        const q = new URLSearchParams(ids.slice(i, i + 50).map((x) => ['broadcaster_user_id', x]));
        const list = await this.call('GET', `/channels?${q}`);
        if (Array.isArray(list)) out.push(...list.map((c) => this.info(obj(c))).filter((c) => c.userId));
      } catch (e) {
        this.logger.warn((e as Error).message);
      }
    }
    return out;
  }

  /** Display names and pictures. */
  async users(ids: string[]): Promise<Map<string, { name: string; avatarUrl: string | null }>> {
    const out = new Map<string, { name: string; avatarUrl: string | null }>();
    for (let i = 0; i < ids.length; i += 50) {
      const list = await this.call('GET', `/users?${new URLSearchParams(ids.slice(i, i + 50).map((x) => ['id', x]))}`);
      if (!Array.isArray(list)) continue;
      for (const u of list.map(obj)) out.set(id(u.user_id), { name: str(u.name).slice(0, 80), avatarUrl: http(u.profile_picture) });
    }
    return out;
  }

  // ── Webhooks ────────────────────────────────────────────

  async subscribe(userId: string): Promise<string | null> {
    const list = await this.call('POST', '/events/subscriptions', {
      broadcaster_user_id: Number(userId),
      events: [{ name: KICK_EVENT, version: 1 }],
      method: 'webhook',
    });
    const r = Array.isArray(list) ? obj(list[0]) : {};
    if (str(r.error)) throw new Error(`Kick webhook: ${str(r.error).slice(0, 120)}`);
    return str(r.subscription_id) || null;
  }
  async unsubscribe(hookId: string): Promise<void> {
    await this.call('DELETE', `/events/subscriptions?${new URLSearchParams({ id: hookId })}`);
  }
  async hooks(): Promise<KickHook[]> {
    const list = await this.call('GET', '/events/subscriptions');
    if (!Array.isArray(list)) throw new Error('Kick webhooks: unexpected answer');
    return list
      .map(obj)
      .filter((h) => str(h.event) === KICK_EVENT)
      .map((h) => ({ id: str(h.id), userId: id(h.broadcaster_user_id) }));
  }

  /** Kick can change its key at any time, so it is fetched, kept for an hour, and fetched again when a signature does not fit. */
  private async publicKey(fresh: boolean): Promise<string> {
    if (this.pem && Date.now() - this.pem.at < (fresh ? 60_000 : 3_600_000)) return this.pem.value;
    const base = this.config.get<string>('KICK_API_BASE', 'https://api.kick.com/public/v1');
    const res = await fetch(`${base}/public-key`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let pem = text;
    try {
      pem = str(obj(obj(JSON.parse(text)).data).public_key);
    } catch {
      // plain PEM
    }
    if (!res.ok || !pem.includes('BEGIN PUBLIC KEY')) throw new Error(`Kick public key: ${res.status}`);
    this.pem = { value: pem, at: Date.now() };
    return pem;
  }
  async validHook(messageId: string, time: string, body: Buffer, signature: string): Promise<boolean> {
    if (!messageId || !signature || !(Math.abs(Date.now() - Date.parse(time)) < 10 * 60_000)) return false;
    const check = (pem: string): boolean => createVerify('RSA-SHA256').update(`${messageId}.${time}.`).update(body).verify(pem, signature, 'base64');
    try {
      return check(await this.publicKey(false)) || check(await this.publicKey(true));
    } catch (e) {
      this.logger.warn((e as Error).message);
      return false;
    }
  }
}

const UA = 'LevelUpBot/1.0 (+https://lvl-up.bot)';
