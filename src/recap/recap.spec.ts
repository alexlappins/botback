import { change, dayStart, minutesByDay, pairFeed, weekBefore } from './recap-week';

it('a day starts at local midnight, also when clocks change', () => {
  expect(dayStart('America/Chicago', 2026, 12, 21).toISOString()).toBe('2026-12-21T06:00:00.000Z');
  expect(dayStart('Europe/Kyiv', 2026, 12, 21).toISOString()).toBe('2026-12-20T22:00:00.000Z');
  expect(dayStart('Asia/Kolkata', 2026, 7, 1).toISOString()).toBe('2026-06-30T18:30:00.000Z');
  expect(dayStart('America/Chicago', 2026, 3, 8).toISOString()).toBe('2026-03-08T06:00:00.000Z');
  expect(dayStart('America/Chicago', 2026, 3, 9).toISOString()).toBe('2026-03-09T05:00:00.000Z');
});
it('the week is seven full days before today', () => {
  const w = weekBefore('America/Chicago', new Date('2026-12-28T16:00:00Z'));
  expect(w.period).toBe('21–27 December');
  expect(w.labels).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
  expect([w.edges[0].toISOString(), w.edges[7].toISOString()]).toEqual(['2026-12-21T06:00:00.000Z', '2026-12-28T06:00:00.000Z']);
  expect(weekBefore('UTC', new Date('2027-01-04T10:00:00Z')).period).toBe('28 December – 3 January');
  expect(weekBefore('UTC', new Date('2026-12-28T10:00:00Z'), 1).period).toBe('14–20 December');
});
it('a stream over midnight is split between the days', () => {
  const { edges } = weekBefore('UTC', new Date('2026-12-28T10:00:00Z'));
  const s = (a: string, b: string | null) => ({ startedAt: new Date(a), endedAt: b ? new Date(b) : null });
  expect(minutesByDay([s('2026-12-21T23:00:00Z', '2026-12-22T01:30:00Z'), s('2026-12-20T22:00:00Z', '2026-12-21T00:10:00Z'), s('2026-12-27T23:30:00Z', null)], edges, new Date('2026-12-28T10:00:00Z'))).toEqual([70, 90, 0, 0, 0, 0, 30]);
});
it('percents only when there is something to compare with', () => {
  expect([change(6, 4), change(3, 6), change(5, 0), change(0, 5), change(1000, 1)]).toEqual([50, -50, undefined, -100, 999]);
});
it('feed rows become sessions', () => {
  const r = (kind: string, tag: string, at: string) => ({ guildId: '1', kind, tag, at: new Date(at) });
  const out = pairFeed([r('stream_offline', 'a', '2026-12-01T00:00:00Z'), r('stream_online', 'a', '2026-12-02T10:00:00Z'), r('stream_online', 'b', '2026-12-02T11:00:00Z'), r('stream_offline', 'a', '2026-12-02T12:00:00Z'), r('stream_online', 'c', '2026-12-02T10:00:00Z'), r('stream_offline', 'c', '2026-12-09T10:00:00Z')]);
  expect(out).toEqual([
    { guildId: '1', tag: 'a', startedAt: new Date('2026-12-02T10:00:00Z'), endedAt: new Date('2026-12-02T12:00:00Z') },
    { guildId: '1', tag: 'b', startedAt: new Date('2026-12-02T11:00:00Z'), endedAt: null },
  ]);
});
