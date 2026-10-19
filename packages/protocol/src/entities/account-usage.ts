import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { isoTimestampSchema } from './common.js';
import { tokenPriceScopeSchema } from './managed-catalogue.js';
import { gatewayPricingSchema, managedModelKindSchema } from './managed-kinds.js';
import { creditUsageTotalsSchema } from './task-usage.js';

const money = z.number().int().nonnegative().safe();
// Runtime IDs are ASCII: this matches SQLite BINARY order without browser/Node APIs.
function after(value: string, previous: string): boolean {
  return value > previous;
}
const identity = {
  version: z.literal(1),
  accountId: runtimeIdSchema,
  mode: z.enum(['shadow', 'enforced']),
  currency: z.literal('USD'),
  unit: z.literal('usd-microcents'),
};
/** Metered liabilities and enforced availability. This read carries no payment or dispatch authority. */
export const accountCreditSchema = z
  .object({
    ...identity,
    observedAt: isoTimestampSchema,
    balance: z
      .object({
        availableMicrocents: z.number().int().safe(),
        reservedMicrocents: money,
        grantedMicrocents: money,
        chargedMicrocents: money,
      })
      .strict(),
    lowThresholdMicrocents: money,
    /** Reserve needed by the last refused step; no payment authority. */
    requiredReserveMicrocents: money.positive().optional(),
    state: z.enum(['ok', 'low', 'out']),
    unmeteredAttempts: z.number().int().nonnegative().safe(),
  })
  .strict()
  .superRefine((value, context) => {
    const balance = value.balance;
    if (
      BigInt(balance.availableMicrocents) +
        BigInt(balance.reservedMicrocents) +
        BigInt(balance.chargedMicrocents) !==
      BigInt(balance.grantedMicrocents)
    )
      context.addIssue({
        code: 'custom',
        path: ['balance'],
        message: 'Credit balance disagrees with liabilities',
      });
    const expected =
      balance.availableMicrocents < (value.requiredReserveMicrocents ?? 1)
        ? 'out'
        : balance.availableMicrocents <= value.lowThresholdMicrocents
          ? 'low'
          : 'ok';
    if (value.state !== expected)
      context.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'Credit state disagrees with balance',
      });
  });
export type AccountCredit = z.infer<typeof accountCreditSchema>;

const legacyPrice = z
  .object({
    publicModelId: z.literal('gpt-5.6-sol'),
    nativeModelId: z.literal('openai.gpt-6.1-sol'),
    region: z.literal('us-east-1'),
    verifiedAt: isoTimestampSchema,
    recheckAfter: isoTimestampSchema,
    pricing: tokenPriceScopeSchema,
    markupPercent: z.number().int().min(0).max(100),
    accountingVersion: z.literal(1),
  })
  .strict();
const price = z.union([
  legacyPrice,
  z
    .object({
      publicModelId: z.string().min(1).max(128),
      nativeModelId: z.string().min(1).max(128),
      region: z.literal('global'),
      verifiedAt: isoTimestampSchema,
      recheckAfter: isoTimestampSchema,
      pricing: gatewayPricingSchema,
      markupPercent: z.number().int().min(0).max(100),
      accountingVersion: z.literal(2),
      kind: managedModelKindSchema,
      mediaPrice: z
        .object({
          unit: z.enum(['image', 'second', 'character', 'minute']),
          rate: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,18})?$/u),
        })
        .strict()
        .optional(),
      mediaReserve: z
        .object({
          unit: z.enum(['image', 'second', 'character', 'minute']),
          quantity: z.number().int().nonnegative().safe(),
          rate: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,18})?$/u),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export const accountUsageAttemptSchema = z
  .object({
    attemptId: runtimeIdSchema,
    subject: z.object({ kind: z.enum(['runtime', 'agent_setup']), id: runtimeIdSchema }).strict(),
    modelId: z.string().min(1).max(128),
    stepIndex: z.number().int().nonnegative().max(10000),
    startedAt: isoTimestampSchema,
    finishedAt: isoTimestampSchema.nullable(),
    state: z.enum(['running', 'completed', 'unknown', 'refused']),
    reserveMicrocents: money,
    chargedMicrocents: money.nullable(),
    costBasis: z.enum(['reserved', 'measured', 'reserve', 'refused']),
    accountingStatus: z.enum([
      'pending',
      'measured',
      'usage-unavailable',
      'accounting-unavailable',
      'outcome-unknown',
      'refused',
    ]),
    upstreamPayer: z
      .enum(['bedrock-byok', 'gateway-credits', 'direct-bedrock', 'unknown'])
      .optional(),
    price,
  })
  .strict()
  .superRefine((row, context) => {
    if (row.modelId !== row.price.publicModelId)
      context.addIssue({
        code: 'custom',
        path: ['modelId'],
        message: 'Usage model disagrees with its admitted price',
      });
    const invalid =
      row.state === 'running'
        ? row.costBasis !== 'reserved' ||
          row.accountingStatus !== 'pending' ||
          row.finishedAt !== null ||
          row.chargedMicrocents !== null
        : row.finishedAt === null ||
          row.chargedMicrocents === null ||
          (row.state === 'refused'
            ? row.costBasis !== 'refused' ||
              row.accountingStatus !== 'refused' ||
              row.chargedMicrocents !== 0
            : row.state === 'unknown'
              ? row.costBasis === 'measured'
                ? row.accountingStatus !== 'measured'
                : row.costBasis !== 'reserve' ||
                  !['outcome-unknown', 'accounting-unavailable'].includes(row.accountingStatus) ||
                  row.chargedMicrocents !== row.reserveMicrocents
              : row.costBasis === 'measured'
                ? row.accountingStatus !== 'measured'
                : row.costBasis !== 'reserve' ||
                  !['usage-unavailable', 'accounting-unavailable'].includes(row.accountingStatus) ||
                  row.chargedMicrocents !== row.reserveMicrocents);
    if (invalid)
      context.addIssue({ code: 'custom', message: 'Attempt accounting disagrees with outcome' });
    if (row.finishedAt !== null && Date.parse(row.finishedAt) < Date.parse(row.startedAt))
      context.addIssue({
        code: 'custom',
        path: ['finishedAt'],
        message: 'Finish precedes admission',
      });
  });
export type AccountUsageAttempt = z.infer<typeof accountUsageAttemptSchema>;

export const accountUsageRequestSchema = z
  .object({
    since: isoTimestampSchema.optional(),
    until: isoTimestampSchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: runtimeIdSchema.optional(),
    /** Opt in so older strict v1 consumers continue to receive their original envelope. */
    includeTotals: z.literal(true).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    if (query.cursor && (!query.since || !query.until))
      context.addIssue({
        code: 'custom',
        message: 'A next-page cursor requires its fixed interval',
      });
    if (
      query.since &&
      query.until &&
      (Date.parse(query.until) <= Date.parse(query.since) ||
        Date.parse(query.until) - Date.parse(query.since) > 366 * 86400000)
    )
      context.addIssue({ code: 'custom', message: 'Usage interval is outside its bound' });
  });
export type AccountUsageRequest = z.infer<typeof accountUsageRequestSchema>;
export const accountUsagePageSchema = z
  .object({
    ...identity,
    since: isoTimestampSchema,
    until: isoTimestampSchema,
    nextCursor: runtimeIdSchema.nullable(),
    attempts: z.array(accountUsageAttemptSchema).max(200),
    /** All metered attempts in this interval, independent of the page cursor. */
    totals: creditUsageTotalsSchema.optional(),
  })
  .strict()
  .superRefine((page, context) => {
    if (
      Date.parse(page.until) <= Date.parse(page.since) ||
      Date.parse(page.until) - Date.parse(page.since) > 366 * 86400000 ||
      new Set(page.attempts.map((row) => row.attemptId)).size !== page.attempts.length
    )
      context.addIssue({
        code: 'custom',
        message: 'Usage page has an invalid interval or duplicate attempt',
      });
    if (page.attempts.some((row) => row.startedAt < page.since || row.startedAt >= page.until))
      context.addIssue({ code: 'custom', message: 'Attempt lies outside the usage interval' });
    if (
      page.attempts.some(
        (row, i) => i > 0 && !after(row.attemptId, page.attempts[i - 1]?.attemptId ?? '')
      ) ||
      (page.nextCursor !== null && page.nextCursor !== page.attempts.at(-1)?.attemptId)
    )
      context.addIssue({ code: 'custom', message: 'Usage cursor or ordering cannot advance' });
  });
export type AccountUsagePage = z.infer<typeof accountUsagePageSchema>;
export const accountUsageReadSchema = z
  .object({ request: accountUsageRequestSchema, page: accountUsagePageSchema })
  .strict()
  .superRefine(({ request, page }, context) => {
    if (
      (request.since && request.since !== page.since) ||
      (request.until && request.until !== page.until) ||
      (request.includeTotals === true && page.totals === undefined) ||
      page.attempts.length > (request.limit ?? 100) ||
      (request.cursor &&
        page.attempts.some((row) => !after(row.attemptId, request.cursor as string)))
    )
      context.addIssue({
        code: 'custom',
        message: 'Usage page does not match its requested window',
      });
  });
