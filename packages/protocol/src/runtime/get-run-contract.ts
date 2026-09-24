import { z } from 'zod';
import { isoTimestampSchema } from '../entities/common.js';
import { RUNTIME_LIMITS, runtimeIdSchema, withSerializedByteCap } from './limits.js';
import { publicResponseSchema } from './public-error.js';
import { runtimeRunSchema } from './run-contract.js';

// `run.get`, split out of run-contract.ts (as start-run-contract.ts was) when
// the answer grew the product settlement marker beside the runtime record.

export const getRunRequestSchema = withSerializedByteCap(
  z.object({ runId: runtimeIdSchema }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Get-run request'
);
export type GetRunRequest = z.infer<typeof getRunRequestSchema>;

/**
 * `run.get` answers with the runtime's own record and, beside it, when the
 * PRODUCT finished settling the run (S-4). The runtime writes `completed`
 * before the finaliser registers outputs and settles receipts, transcript and
 * promotion; `productSettledAt` is the product run's end, written only when
 * that settlement commits. `null` means not settled yet (or never, while an
 * effect is still unresolved). Absent means the utility does not compose the
 * product lifecycle, so there is nothing to wait for.
 */
export const getRunResponseSchema = publicResponseSchema(
  z
    .object({
      run: runtimeRunSchema,
      productSettledAt: isoTimestampSchema.nullable().optional(),
    })
    .strict()
);
export type GetRunResponse = z.infer<typeof getRunResponseSchema>;
