import session from 'express-session';
import type { DataSource } from 'typeorm';

type Callback = (err?: unknown) => void;

/**
 * Sessions kept in Postgres instead of process memory, so a bot restart or a
 * deploy no longer signs everybody out (dashboard users mid-checkout included).
 *
 * Deliberately fail-soft: if the database hiccups, a request is treated as
 * "not signed in" rather than answered with a 500, and a failed save is logged
 * instead of crashing the response. Sessions are a convenience; the bot and the
 * API must keep working without them.
 */
export class PgSessionStore extends session.Store {
  private readonly ready: Promise<void>;

  constructor(
    private readonly ds: DataSource,
    private readonly ttlMs: number,
  ) {
    super();
    this.ready = this.ds
      .query(
        `CREATE TABLE IF NOT EXISTS http_sessions (
           sid        varchar(128) PRIMARY KEY,
           data       jsonb        NOT NULL,
           expires_at timestamptz  NOT NULL
         )`,
      )
      .then(() =>
        this.ds.query(
          `CREATE INDEX IF NOT EXISTS http_sessions_expires_idx ON http_sessions (expires_at)`,
        ),
      )
      .then(() => undefined)
      .catch((e) => {
        console.error('[sessions] could not prepare http_sessions table:', (e as Error).message);
      });
    // Hourly sweep of expired rows; never keeps the process alive on its own.
    const timer = setInterval(() => void this.prune(), 60 * 60 * 1000);
    timer.unref();
  }

  private expiry(sess: session.SessionData | undefined): Date {
    const raw = sess?.cookie?.expires;
    const date = raw ? new Date(raw as unknown as string) : new Date(Date.now() + this.ttlMs);
    return Number.isNaN(date.getTime()) ? new Date(Date.now() + this.ttlMs) : date;
  }

  get(sid: string, cb: (err: unknown, sess?: session.SessionData | null) => void): void {
    this.ready
      .then(() =>
        this.ds.query(`SELECT data FROM http_sessions WHERE sid = $1 AND expires_at > now()`, [sid]),
      )
      .then((rows: Array<{ data: session.SessionData }>) => cb(null, rows[0]?.data ?? null))
      .catch((e) => {
        console.error('[sessions] read failed:', (e as Error).message);
        cb(null, null);
      });
  }

  set(sid: string, sess: session.SessionData, cb?: Callback): void {
    this.ready
      .then(() =>
        this.ds.query(
          `INSERT INTO http_sessions (sid, data, expires_at)
           VALUES ($1, $2::jsonb, $3::timestamptz)
           ON CONFLICT (sid) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at`,
          [sid, JSON.stringify(sess), this.expiry(sess)],
        ),
      )
      .then(() => cb?.())
      .catch((e) => {
        console.error('[sessions] save failed:', (e as Error).message);
        cb?.();
      });
  }

  destroy(sid: string, cb?: Callback): void {
    this.ready
      .then(() => this.ds.query(`DELETE FROM http_sessions WHERE sid = $1`, [sid]))
      .then(() => cb?.())
      .catch((e) => {
        console.error('[sessions] delete failed:', (e as Error).message);
        cb?.();
      });
  }

  /** Extend the lifetime, but write at most about once an hour per session. */
  touch(sid: string, sess: session.SessionData, cb?: Callback): void {
    this.ready
      .then(() =>
        this.ds.query(
          `UPDATE http_sessions SET expires_at = $2::timestamptz
            WHERE sid = $1 AND expires_at < $2::timestamptz - interval '1 hour'`,
          [sid, this.expiry(sess)],
        ),
      )
      .then(() => cb?.())
      .catch(() => cb?.());
  }

  private async prune(): Promise<void> {
    try {
      await this.ready;
      await this.ds.query(`DELETE FROM http_sessions WHERE expires_at < now()`);
    } catch {
      /* next sweep will retry */
    }
  }
}
