import { z } from 'zod';
import { RUNTIME_LIMITS, runtimeIdSchema, withSerializedByteCap } from './limits.js';
import { publicResponseSchema } from './public-error.js';
import { runtimeRunSchema } from './run-contract.js';

/** A fresh attempt of a failed run, using its durable input without another user message. */
export const retryRunRequestSchema = withSerializedByteCap(
  z.object({ runId: runtimeIdSchema, clientRequestId: runtimeIdSchema }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Retry-run request'
);
export type RetryRunRequest = z.infer<typeof retryRunRequestSchema>;
export const retryRunResponseSchema = publicResponseSchema(
  z.object({ run: runtimeRunSchema, retryOfRunId: runtimeIdSchema }).strict()
);
export type RetryRunResponse = z.infer<typeof retryRunResponseSchema>;
