import { describe, expect, it } from 'vitest';

import { dailyCounts, lastDays } from './runDays';

const day = (date: string, runs: number) => ({ date, runs, errors: 0 });

describe('runs by day', () => {
  it('counts the last seven days, zero-filled, ending today', () => {
    expect(lastDays([day('2026-11-21', 1), day('2026-11-25', 2)], '2026-11-27')).toEqual([
      { date: '2026-11-21', count: 1 },
      { date: '2026-11-22', count: 0 },
      { date: '2026-11-23', count: 0 },
      { date: '2026-11-24', count: 0 },
      { date: '2026-11-25', count: 2 },
      { date: '2026-11-26', count: 0 },
      { date: '2026-11-27', count: 0 },
    ]);
  });

  it('takes every run counted, not a page of them', () => {
    expect(lastDays([day('2026-12-02', 120)], '2026-12-02')[6]).toEqual({ date: '2026-12-02', count: 120 });
  });

  it('ends on the last day counted when that is later than today here', () => {
    const week = lastDays([day('2026-11-28', 1)], '2026-11-27');
    expect(week[6]).toEqual({ date: '2026-11-28', count: 1 });
    expect(week[0]!.date).toBe('2026-11-22');
  });

  it('crosses a month end', () => {
    expect(lastDays([], '2026-12-02').map((d) => d.date)).toEqual([
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]);
  });

  it('charts every day from the first counted to the last', () => {
    expect(dailyCounts([day('2026-11-29', 1), day('2026-12-01', 3)])).toEqual([
      { date: '2026-11-29', count: 1 },
      { date: '2026-11-30', count: 0 },
      { date: '2026-12-01', count: 3 },
    ]);
  });
});
