import { describe, expect, it } from 'vitest';
import {
  accountCreditSchema,
  accountUsageAttemptSchema,
  accountUsagePageSchema,
  accountUsageReadSchema,
  accountUsageRequestSchema,
  channelMap,
} from '../src/index.js';

const identity = {
  version: 1,
  accountId: 'account-one',
  mode: 'shadow',
  currency: 'USD',
  unit: 'usd-microcents',
};
const credit = (available = 500000000) => ({
  ...identity,
  observedAt: '2026-10-13T09:00:00.000Z',
  balance: {
    availableMicrocents: available,
    reservedMicrocents: 0,
    grantedMicrocents: 500000000,
    chargedMicrocents: 500000000 - available,
  },
  lowThresholdMicrocents: 100000000,
  state: available <= 0 ? 'out' : available <= 100000000 ? 'low' : 'ok',
  unmeteredAttempts: 0,
});
const rate = { base: '0.0000022', tiers: null };
const row = (attemptId = 'a') => ({
  attemptId,
  subject: { kind: 'runtime', id: 'runtime-run' },
  modelId: 'gpt-5.6-sol',
  stepIndex: 0,
  startedAt: '2026-10-13T08:00:00.000Z',
  finishedAt: '2026-10-13T08:01:00.000Z',
  state: 'completed',
  reserveMicrocents: 20,
  chargedMicrocents: 10,
  costBasis: 'measured',
  accountingStatus: 'measured',
  price: {
    publicModelId: 'gpt-5.6-sol',
    nativeModelId: 'openai.gpt-6.1-sol',
    region: 'us-east-1',
    verifiedAt: '2026-10-02T00:00:00.000Z',
    recheckAfter: '2026-11-02T00:00:00.000Z',
    pricing: { scope: 'us', input: rate, output: rate, cacheRead: rate, cacheWrite: rate },
    markupPercent: 0,
    accountingVersion: 1,
  },
});
const page = () => ({
  ...identity,
  since: '2026-10-01T00:00:00.000Z',
  until: '2026-10-14T00:00:00.000Z',
  nextCursor: null,
  attempts: [row()],
});
describe('dedicated bounded shadow credit contract', () => {
  it('accepts tracked ok/low/out balances and unavailable null, preserving negative shadow balances', () => {
    for (const value of [500000000, 50000000, 0, -1])
      expect(accountCreditSchema.parse(credit(value)).state).toBe(credit(value).state);
    expect(channelMap.account.credit.response.parse(null)).toBeNull();
    expect(channelMap.account.usage.response.parse(null)).toBeNull();
    expect(accountCreditSchema.safeParse({ ...credit(), state: 'own-provider' }).success).toBe(
      false
    );
  });
  it('rejects fabricated/mismatched balances, unsafe money and extra credential fields', () => {
    expect(accountCreditSchema.safeParse({ ...credit(), token: 'private' }).success).toBe(false);
    expect(accountCreditSchema.safeParse({ ...credit(), state: 'low' }).success).toBe(false);
    expect(
      accountCreditSchema.safeParse({
        ...credit(),
        balance: { ...credit().balance, chargedMicrocents: 1 },
      }).success
    ).toBe(false);
    expect(
      accountCreditSchema.safeParse({
        ...credit(),
        lowThresholdMicrocents: Number.MAX_SAFE_INTEGER + 1,
      }).success
    ).toBe(false);
  });
  it('separates measured, reserve, pending and verified-refusal accounting', () => {
    expect(accountUsageAttemptSchema.parse(row()).costBasis).toBe('measured');
    expect(
      accountUsageAttemptSchema.parse({
        ...row(),
        state: 'unknown',
        costBasis: 'reserve',
        accountingStatus: 'outcome-unknown',
        chargedMicrocents: 20,
      }).costBasis
    ).toBe('reserve');
    expect(
      accountUsageAttemptSchema.parse({
        ...row(),
        state: 'running',
        costBasis: 'reserved',
        accountingStatus: 'pending',
        chargedMicrocents: null,
        finishedAt: null,
      }).chargedMicrocents
    ).toBeNull();
    expect(
      accountUsageAttemptSchema.parse({
        ...row(),
        state: 'refused',
        costBasis: 'refused',
        accountingStatus: 'refused',
        chargedMicrocents: 0,
      }).chargedMicrocents
    ).toBe(0);
    expect(
      accountUsageAttemptSchema.safeParse({ ...row(), modelId: 'another-model' }).success
    ).toBe(false);
    // A failed download/stream can still carry the provider's final bill.
    expect(accountUsageAttemptSchema.safeParse({ ...row(), state: 'unknown' }).success).toBe(true);
    expect(
      accountUsageAttemptSchema.safeParse({
        ...row(),
        state: 'unknown',
        accountingStatus: 'outcome-unknown',
      }).success
    ).toBe(false);
  });
  it('requires unique ordered IDs, advancing cursor and the exact requested interval', () => {
    expect(accountUsagePageSchema.parse(page()).attempts).toHaveLength(1);
    expect(
      accountUsageReadSchema.safeParse({ request: { includeTotals: true }, page: page() }).success
    ).toBe(false);
    expect(
      accountUsagePageSchema.safeParse({ ...page(), attempts: [row('b'), row('a')] }).success
    ).toBe(false);
    expect(accountUsagePageSchema.safeParse({ ...page(), attempts: [row(), row()] }).success).toBe(
      false
    );
    expect(accountUsagePageSchema.safeParse({ ...page(), nextCursor: 'wrong' }).success).toBe(
      false
    );
    expect(
      accountUsageReadSchema.safeParse({ request: { cursor: 'a' }, page: page() }).success
    ).toBe(false);
    expect(
      accountUsageReadSchema.safeParse({
        request: { until: '2026-10-15T00:00:00.000Z' },
        page: page(),
      }).success
    ).toBe(false);
    expect(
      accountUsageReadSchema.parse({
        request: { cursor: '0', limit: 1, since: page().since, until: page().until },
        page: { ...page(), nextCursor: 'a' },
      }).page.nextCursor
    ).toBe('a');
  });
  it('bounds requests and keeps account IDs and arbitrary options out of the request', () => {
    for (const value of [
      { limit: 201 },
      { limit: 0 },
      { accountId: 'other' },
      { cursor: 'x'.repeat(161) },
      { since: '2020-01-01T00:00:00.000Z', until: '2026-10-14T00:00:00.000Z' },
    ])
      expect(accountUsageRequestSchema.safeParse(value).success).toBe(false);
    expect(channelMap.account.credit.request.parse(undefined)).toBeUndefined();
  });
});

it('enforced credit reports out when a positive balance cannot fund the required reserve', () => {
  const value = { ...credit(1), mode: 'enforced', requiredReserveMicrocents: 100, state: 'out' };
  expect(accountCreditSchema.parse(value).state).toBe('out');
  expect(accountCreditSchema.safeParse({ ...value, state: 'low' }).success).toBe(false);
  expect(accountCreditSchema.safeParse({ ...value, requiredReserveMicrocents: 0 }).success).toBe(
    false
  );
});
