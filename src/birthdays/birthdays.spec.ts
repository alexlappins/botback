import { daysUntil, greetedToday, localNow, parseMonth, validDate, validZone } from './birthday-dates';

const at = (year: number, month: number, day: number) => ({ year, month, day, hour: 12 });
it('real dates only', () => {
  expect(validDate(29, 2)).toBe(true);
  expect([validDate(30, 2), validDate(31, 4), validDate(0, 1), validDate(1, 13), validDate(NaN, 1)]).toEqual([false, false, false, false, false]);
});
it('29 February is greeted on the 28th in a common year and only then', () => {
  expect(greetedToday(at(2027, 2, 28))).toHaveLength(2);
  expect(greetedToday(at(2028, 2, 28))).toHaveLength(1);
  expect(greetedToday(at(2028, 2, 29))).toEqual([{ day: 29, month: 2 }]);
  expect(daysUntil(29, 2, at(2027, 2, 28))).toBe(0);
});
it('days until', () => {
  expect(daysUntil(24, 12, at(2026, 12, 24))).toBe(0);
  expect(daysUntil(23, 12, at(2026, 12, 24))).toBe(364);
  expect(daysUntil(1, 1, at(2026, 12, 31))).toBe(1);
});
it('the day follows the time zone of the server', () => {
  const t = new Date('2026-12-24T23:30:00Z');
  expect(localNow('Europe/Kyiv', t)).toEqual({ year: 2026, month: 12, day: 25, hour: 1 });
  expect(localNow('America/Chicago', t)).toEqual({ year: 2026, month: 12, day: 24, hour: 17 });
  expect(localNow('UTC', new Date('2026-12-24T00:10:00Z')).hour).toBe(0);
  expect([validZone('Europe/Kyiv'), validZone('Mars/Base'), validZone(null)]).toEqual([true, false, false]);
});
it('months as people type them', () => {
  expect([parseMonth('12'), parseMonth(' dec '), parseMonth('December'), parseMonth('13'), parseMonth('ju'), parseMonth('груд')]).toEqual([12, 12, 12, null, null, null]);
});
