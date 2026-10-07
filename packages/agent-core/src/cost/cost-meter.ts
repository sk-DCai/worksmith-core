import { z } from 'zod';

import { nonnegativeSafeIntegerSchema } from '../shared/integer-schemas.js';

export const ModelUsageRecordSchema = z
  .object({
    agentId: z.string().min(1),
    runId: z.string().min(1),
    modelId: z.string().min(1),
    usageEventId: z.string().min(1),
    attemptId: z.string().min(1),
    stepIndex: nonnegativeSafeIntegerSchema,
    attemptNumber: z.number().int().positive().safe(),
    billingStatus: z.enum(['reported', 'estimated', 'unknown_after_interrupt', 'none']),
    unknownAfterInterrupt: z.boolean().default(false),
    inputTokens: nonnegativeSafeIntegerSchema.optional(),
    outputTokens: nonnegativeSafeIntegerSchema.optional(),
  })
  .strict();
export type ModelUsageRecord = z.infer<typeof ModelUsageRecordSchema>;

export interface CostMeter {
  recordModelUsage(input: ModelUsageRecord): Promise<void>;
}

export interface AccumulatedCostMeter extends CostMeter {
  readonly records: readonly ModelUsageRecord[];
  totals(): {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export function createInMemoryCostMeter(): AccumulatedCostMeter {
  let records: readonly ModelUsageRecord[] = Object.freeze([]);
  const usageEventIds = new Set<string>();
  return {
    get records() {
      return records;
    },
    async recordModelUsage(input) {
      const record = Object.freeze(ModelUsageRecordSchema.parse(input));
      if (usageEventIds.has(record.usageEventId)) return;
      usageEventIds.add(record.usageEventId);
      records = Object.freeze([...records, record]);
    },
    totals() {
      return records.reduce(
        (total, record) => ({
          inputTokens: total.inputTokens + (record.inputTokens ?? 0),
          outputTokens: total.outputTokens + (record.outputTokens ?? 0),
        }),
        { inputTokens: 0, outputTokens: 0 }
      );
    },
  };
}
