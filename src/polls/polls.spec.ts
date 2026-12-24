import { percents } from './poll-card';
import { pollMinutes } from './polls.commands';
import { cleanPoll, nextPicks } from './polls.service';

it('percents always add up to 100', () => {
  for (const v of [[1, 1, 1], [31, 18, 12, 7], [0, 5], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]) expect(percents(v).reduce((a, b) => a + b)).toBe(100);
  expect(percents([0, 0])).toEqual([0, 0]);
});
it('a press votes, changes or takes the vote back', () => {
  expect(nextPicks([], 1, false)).toEqual([1]);
  expect(nextPicks([1], 0, false)).toEqual([0]);
  expect(nextPicks([1], 1, false)).toEqual([]);
  expect(nextPicks([2], 0, true)).toEqual([0, 2]);
  expect(nextPicks([0, 2], 0, true)).toEqual([2]);
});
it('cleans a draft', () => {
  const d = cleanPoll({ question: ' A \n b ', options: ['x', 'X', ' ', 'y', 5], durationMin: 1, channelId: 'bad', anonymous: 'yes' });
  expect(d).toMatchObject({ question: 'A b', options: ['x', 'y'], durationMin: 5, channelId: null, anonymous: false });
  expect(() => cleanPoll({ question: 'q', options: ['same', 'SAME'] })).toThrow('two different');
  expect(() => cleanPoll({ question: '', options: ['a', 'b'] })).toThrow('question');
  expect(() => cleanPoll({ question: 'q', options: Array.from({ length: 11 }, (_, i) => `o${i}`) })).toThrow('up to 10');
});
it('durations', () => {
  expect([pollMinutes('30m'), pollMinutes('2h'), pollMinutes('1w'), pollMinutes('1m'), pollMinutes('31d'), pollMinutes('soon')]).toEqual([30, 120, 10080, null, null, null]);
});
