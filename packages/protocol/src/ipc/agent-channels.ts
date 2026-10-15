import { z } from 'zod';
import { approvalRequestSchema, grantModeSchema } from '../entities/index.js';
import { runUsagePageSchema } from '../entities/run-usage.js';
import {
  ackRunRequestSchema,
  ackRunResponseSchema,
  createRunStreamSubscriptionValidator,
  getRunRequestSchema,
  getRunResponseSchema,
  publicResponseSchema,
  RUNTIME_LIMITS,
  retryRunRequestSchema,
  retryRunResponseSchema,
  runStreamControlSchema,
  runStreamDeliverySchema,
  runStreamLifecycleCheckpointSchema,
  runtimeIdSchema,
  runtimeRunSchema,
  startRunRequestSchema,
  startRunResponseSchema,
  stopRunRequestSchema,
  stopRunResponseSchema,
  subscribeRunExchangeSchema,
  subscribeRunRequestSchema,
  subscribeRunResponseSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel, defineStreamChannel } from './channel.js';
import { approvalTokenSchema } from './channel-schemas.js';

/** Agent utility process. */
const agentChannelDefinitions = {
  recoverRuntime: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  startRun: defineChannel({
    request: startRunRequestSchema,
    response: startRunResponseSchema,
  }),
  retryRun: defineChannel({
    request: retryRunRequestSchema,
    response: retryRunResponseSchema,
  }),
  getRun: defineChannel({
    request: getRunRequestSchema,
    response: getRunResponseSchema,
  }),
  getRunUsage: defineChannel({
    request: withSerializedByteCap(
      z
        .object({
          runId: runtimeIdSchema,
          cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        })
        .strict(),
      RUNTIME_LIMITS.requestBytes,
      'Get-run-usage request'
    ),
    response: publicResponseSchema(z.object({ usage: runUsagePageSchema }).strict()),
  }),
  stopRun: defineChannel({
    request: stopRunRequestSchema,
    response: stopRunResponseSchema,
  }),
  subscribeRun: defineStreamChannel({
    request: subscribeRunRequestSchema,
    response: subscribeRunResponseSchema,
    delivery: runStreamDeliverySchema,
    control: runStreamControlSchema,
    exchange: subscribeRunExchangeSchema,
    checkpoint: runStreamLifecycleCheckpointSchema,
    createStateValidator: createRunStreamSubscriptionValidator,
  }),
  ackRun: defineChannel({
    request: ackRunRequestSchema,
    response: ackRunResponseSchema,
  }),
  listApprovals: defineChannel({
    request: withSerializedByteCap(
      z.object({ runId: runtimeIdSchema }).strict(),
      RUNTIME_LIMITS.requestBytes,
      'Approval-list request'
    ),
    response: publicResponseSchema(
      z.object({ approval: approvalRequestSchema.nullable() }).strict()
    ),
  }),
  resolveApproval: defineChannel({
    request: withSerializedByteCap(
      z
        .object({
          clientRequestId: runtimeIdSchema,
          runId: runtimeIdSchema,
          approvalId: runtimeIdSchema,
          approved: z.boolean(),
          token: approvalTokenSchema,
          // W3 (§D6): 'always' additionally mints a standing grant. Defaults to
          // 'once' so existing W1 callers that omit it keep working unchanged.
          grantMode: grantModeSchema.default('once'),
        })
        .strict(),
      RUNTIME_LIMITS.requestBytes,
      'Resolve-approval request'
    ),
    response: publicResponseSchema(z.object({ run: runtimeRunSchema }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const agentChannels: Readonly<typeof agentChannelDefinitions> = agentChannelDefinitions;
