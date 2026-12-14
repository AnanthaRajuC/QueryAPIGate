import { describe, expect, it } from 'vitest';

import { addReading, callRate, rateText, uptimeText, type Reading } from './metrics';

const reading = (at: number, calls: number, started = 1): Reading => ({ at: at * 1000, calls, started });
const rate = (...readings: Reading[]) =>
  callRate(readings.reduce((all: Reading[], r) => addReading(all, r), []));

describe('calls a second', () => {
  it('is unknown until the server has answered twice', () => {
    expect(rate()).toBeNull();
    expect(rate(reading(0, 100))).toBeNull();
    expect(rate(reading(0, 100), reading(5, 100))).toBe(0);
    expect(rate(reading(0, 100), reading(5, 150))).toBe(10);
  });

  it('averages the last 10 seconds, not what came before', () => {
    expect(rate(reading(0, 0), reading(5, 9000), reading(10, 9010), reading(15, 9020))).toBe(2);
  });

  it('reads one instance at a time, where several answer in turn', () => {
    const readings = [reading(0, 1000, 1), reading(5, 8, 2), reading(10, 1100, 1), reading(15, 28, 2)];
    expect(rate(...readings)).toBe(2); // the second's 20 calls in 10 s
    // seldom enough to miss the window: since it last answered
    expect(rate(reading(0, 0, 1), reading(5, 0, 2), reading(10, 0, 2), reading(20, 100, 1))).toBe(5);
  });

  it('starts again when the server restarts, or the tab has been away', () => {
    expect(rate(reading(0, 5000, 1), reading(5, 3, 2))).toBeNull();
    expect(rate(reading(0, 0), reading(3600, 5000))).toBeNull();
    expect(rate(reading(0, 5000), reading(5, 3))).toBeNull(); // no start given (an older server): the count says so
  });

  it('is short', () => {
    expect([0, 0.04, 3.44, 9.96, 250.4, 999.6, 22_312, 1_240_000].map(rateText)).toEqual([
      '0',
      '0',
      '3.4',
      '10',
      '250',
      '1k',
      '22.3k',
      '1.2M',
    ]);
  });
});

describe('uptime', () => {
  it('in its two largest units', () => {
    expect([-3, 0, 58.9, 178, 3600, 11_520, 446_400].map(uptimeText)).toEqual([
      '0s',
      '0s',
      '58s',
      '2m 58s',
      '1h 0m',
      '3h 12m',
      '5d 4h',
    ]);
  });
});
