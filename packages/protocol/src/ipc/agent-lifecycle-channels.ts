import { z } from 'zod';
import {
  agentRestoreResultSchema,
  agentSchema,
  archivedAgentSchema,
  isoTimestampSchema,
} from '../entities/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';

export const agentTranscriptRetentionReceiptSchema = z
  .object({ exportedAt: isoTimestampSchema })
  .strict();

export const agentTranscriptRetentionStateSchema = z
  .object({
    agentId: runtimeIdSchema,
    agentName: z.string().min(1).max(256),
    archivedAt: isoTimestampSchema.nullable(),
    eligibleAt: isoTimestampSchema.nullable(),
    remainingDays: z.number().int().nonnegative(),
    receipt: agentTranscriptRetentionReceiptSchema.nullable(),
    deletedAt: isoTimestampSchema.nullable(),
    canDelete: z.boolean(),
  })
  .strict();

export type AgentTranscriptRetentionState = z.infer<typeof agentTranscriptRetentionStateSchema>;

const retentionRequest = withSerializedByteCap(
  z.object({ agentId: runtimeIdSchema }).strict(),
  RUNTIME_LIMITS.requestBytes,
  'Agent-transcript retention request'
);

const retentionOutcome = (status: 'cancelled' | 'exported' | 'deleted') =>
  z.object({ status: z.literal(status), state: agentTranscriptRetentionStateSchema }).strict();

export const agentLifecycleChannels = {
  listArchived: defineChannel({
    request: z.object({}).strict(),
    response: publicResponseSchema(
      z.object({ agents: z.array(archivedAgentSchema).max(1000) }).strict()
    ),
  }),
  restore: defineChannel({
    request: z
      .object({ agentId: runtimeIdSchema, restoreToken: z.string().regex(/^[a-f0-9]{32}$/u) })
      .strict(),
    response: publicResponseSchema(agentRestoreResultSchema),
  }),
  archive: defineChannel({
    request: withSerializedByteCap(
      z.object({ agentId: runtimeIdSchema }).strict(),
      RUNTIME_LIMITS.requestBytes,
      'Agent-archive request'
    ),
    response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
  }),
  getTranscriptRetention: defineChannel({
    request: retentionRequest,
    response: publicResponseSchema(agentTranscriptRetentionStateSchema),
  }),
  exportTranscript: defineChannel({
    request: retentionRequest,
    response: publicResponseSchema(
      z.union([retentionOutcome('cancelled'), retentionOutcome('exported')])
    ),
  }),
  deleteTranscript: defineChannel({
    request: retentionRequest,
    response: publicResponseSchema(
      z.union([retentionOutcome('cancelled'), retentionOutcome('deleted')])
    ),
  }),
} as const;
