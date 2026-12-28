import { expect, test } from 'bun:test';
import { estimate, maxDays, maxGiB } from './retention';

const plan = { snapshot: 16, days: 30, capacity: 512, mirror: false };

test('only whole daily backups fit and mirrored copies share the budget', () => {
  expect(estimate(plan)).toEqual({ required: 480, remaining: 32, fits: 32 });
  expect(estimate({ ...plan, mirror: true, capacity: 511 })).toEqual({ required: 960, remaining: -449, fits: 15 });
  expect(estimate({ ...plan, capacity: 480 })?.remaining).toBe(0);
  expect(estimate({ ...plan, capacity: 15 })?.fits).toBe(0);
});

test('rejects empty, fractional and out-of-range values before calculating', () => {
  for (const key of ['snapshot', 'days', 'capacity']) {
    for (const invalid of [undefined, 0, -1, 1.5, NaN, Infinity, maxGiB + 1]) {
      expect(estimate({ ...plan, [key]: invalid })).toBeNull();
    }
  }
  expect(estimate({ ...plan, days: maxDays + 1 })).toBeNull();
  expect(estimate({ ...plan, snapshot: maxGiB, days: maxDays, mirror: true })?.required).toBe(7_300_000_000_000);
});
