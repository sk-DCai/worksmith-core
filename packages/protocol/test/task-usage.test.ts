import { expect, it } from 'vitest';
import {
  creditUsageTotalsSchema,
  sumCreditUsageTotals,
  TASK_USAGE_SUBJECT_LIMIT,
  taskUsageRequestSchema,
  taskUsageSchema,
  taskUsageSubjectsSchema,
} from '../src/index.js';

const zero = sumCreditUsageTotals([]);
it('adds exact integer charges and rejects unsafe totals and invented balances', () => {
  expect(
    sumCreditUsageTotals([
      { ...zero, attempts: 1, measuredMicrocents: 100, chargedMicrocents: 100 },
      {
        ...zero,
        attempts: 1,
        estimatedAttempts: 1,
        estimatedMicrocents: 25,
        chargedMicrocents: 25,
      },
    ])
  ).toMatchObject({
    attempts: 2,
    chargedMicrocents: 125,
    measuredMicrocents: 100,
    estimatedMicrocents: 25,
  });
  expect(() =>
    sumCreditUsageTotals([
      {
        ...zero,
        chargedMicrocents: Number.MAX_SAFE_INTEGER,
        measuredMicrocents: Number.MAX_SAFE_INTEGER,
      },
      { ...zero, chargedMicrocents: 1, measuredMicrocents: 1 },
    ])
  ).toThrow();
  expect(creditUsageTotalsSchema.safeParse({ ...zero, chargedMicrocents: 1 }).success).toBe(false);
  expect(creditUsageTotalsSchema.safeParse({ ...zero, pendingAttempts: 1 }).success).toBe(false);
});
it('rejects duplicate tasks/subjects and foreign selectors at the public boundary', () => {
  for (const request of [
    { taskIds: [] },
    { taskIds: ['a', 'a'] },
    { taskIds: ['a'], accountId: 'other' },
    { taskIds: Array.from({ length: 51 }, (_, i) => String(i)) },
  ])
    expect(taskUsageRequestSchema.safeParse(request).success).toBe(false);
  expect(
    taskUsageSubjectsSchema.safeParse({
      tasks: [{ taskId: 'a', botId: 'bot', runIds: ['same', 'same'] }],
    }).success
  ).toBe(false);
  expect(
    taskUsageSubjectsSchema.safeParse({
      tasks: [
        {
          taskId: 'a',
          botId: 'bot',
          runIds: Array.from({ length: TASK_USAGE_SUBJECT_LIMIT + 1 }, (_, i) => `run-${i}`),
        },
      ],
    }).success
  ).toBe(false);
});
it('never accepts zero or a settled total when usage is absent, pending, or unmetered', () => {
  const response = (totals: typeof zero, totalMicrocents: number | null, estimated = false) => ({
    version: 1,
    accountId: 'account',
    currency: 'USD',
    unit: 'usd-microcents',
    observedAt: '2026-10-19T00:00:00.000Z',
    tasks: [{ taskId: 'task', botId: 'bot', totals, totalMicrocents, estimated }],
  });
  expect(taskUsageSchema.safeParse(response(zero, null)).success).toBe(true);
  expect(taskUsageSchema.safeParse(response(zero, 0)).success).toBe(false);
  expect(
    taskUsageSchema.safeParse(response({ ...zero, attempts: 1, pendingAttempts: 1 }, 0)).success
  ).toBe(false);
  expect(
    taskUsageSchema.safeParse(response({ ...zero, attempts: 1, unmeteredAttempts: 1 }, 0)).success
  ).toBe(false);
  expect(taskUsageSchema.safeParse(response({ ...zero, attempts: 1 }, 0)).success).toBe(true);
  const reserve = {
    ...zero,
    attempts: 1,
    estimatedAttempts: 1,
    estimatedMicrocents: 10,
    chargedMicrocents: 10,
  };
  expect(taskUsageSchema.safeParse(response(reserve, 10, false)).success).toBe(false);
  expect(taskUsageSchema.safeParse(response(reserve, 10, true)).success).toBe(true);
});
