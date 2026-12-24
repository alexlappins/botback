import { TwitchSubscriptionManagerService } from './twitch-subscription-manager.service';

type Row = { id: number; streamSubscriptionId: string; eventType: string; platformSubscriptionId: string | null };

function setup() {
  let n = 0;
  const rows: Row[] = [];
  const val = (w: any, v: any) => (w && typeof w === 'object' && w._type === 'not' ? v !== w._value : v === w);
  const match = (r: any, w: any) => Object.keys(w).every((k) => val(w[k], r[k]));
  const repo: any = {
    find: async ({ where }: any) => rows.filter((r) => match(r, where)).map((r) => ({ ...r })),
    findOne: async ({ where }: any) => rows.find((r) => match(r, where)) ?? null,
    count: async ({ where }: any) => rows.filter((r) => match(r, where)).length,
    create: (x: any) => ({ platformSubscriptionId: null, ...x }),
    save: async (x: any) => {
      if (!x.id) {
        x.id = ++n;
        rows.push(x);
      }
      return x;
    },
    delete: async (w: any) => {
      for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i], w)) rows.splice(i, 1);
    },
    update: async (w: any, p: any) => rows.filter((r) => match(r, w)).forEach((r) => Object.assign(r, p)),
  };
  const remote = new Map<string, any>();
  const helix: any = {
    createWebhookSubscription: async (a: any) => {
      for (const r of remote.values())
        if (r.type === a.type && r.condition.broadcaster_user_id === a.condition.broadcaster_user_id)
          throw new Error('Helix POST https://x → 409 {"error":"Conflict"}');
      const s = { id: `s${++n}`, type: a.type, status: 'enabled', condition: a.condition, transport: { method: 'webhook', callback: a.callback } };
      remote.set(s.id, s);
      return s;
    },
    listEventSubSubscriptions: async () => [...remote.values()],
    deleteEventSubSubscription: async (id: string) => void remote.delete(id),
  };
  const config: any = { get: () => 'https://cb', getOrThrow: () => 'https://cb' };
  const svc: any = Object.create(TwitchSubscriptionManagerService.prototype);
  Object.assign(svc, {
    logger: { log() {}, warn() {}, error() {} },
    subscriptionTypes: ['stream.online', 'stream.offline'],
    platformSubRepo: repo,
    helix,
    config,
    tokens: { isConfigured: () => true },
  });
  return { svc, rows, remote };
}

const A: any = { id: 'a', platformUserId: '7', platformUsername: 'x' };
const B: any = { id: 'b', platformUserId: '7', platformUsername: 'x' };

describe('one streamer on two servers', () => {
  it('the second server reuses the subscription and removing one keeps the other', async () => {
    const { svc, rows, remote } = setup();
    await svc.ensureSubscriptionsFor(A);
    await svc.ensureSubscriptionsFor(B);
    expect(remote.size).toBe(2);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => remote.has(r.platformSubscriptionId!))).toBe(true);
    await svc.removeSubscriptionsFor('a');
    expect(remote.size).toBe(2);
    await svc.removeSubscriptionsFor('b');
    expect(remote.size).toBe(0);
  });

  it('resubscribe replaces it for both servers', async () => {
    const { svc, rows, remote } = setup();
    await svc.ensureSubscriptionsFor(A);
    await svc.ensureSubscriptionsFor(B);
    const before = [...remote.keys()];
    await svc.resubscribe(A);
    expect(remote.size).toBe(2);
    expect([...remote.keys()].some((k) => before.includes(k))).toBe(false);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => remote.has(r.platformSubscriptionId!))).toBe(true);
  });

  it('a dead shared subscription is recreated', async () => {
    const { svc, remote } = setup();
    await svc.ensureSubscriptionsFor(A);
    for (const r of remote.values()) r.status = 'notification_failures_exceeded';
    await svc.ensureSubscriptionsFor(B);
    expect([...remote.values()].map((r) => r.status)).toEqual(['enabled', 'enabled']);
  });
});
