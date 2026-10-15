import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { runtimeIdSchema } from '../runtime/limits.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { publicErrorSchema } from '../runtime/public-error.js';
import {
  agentCreationIntentSchema,
  creationModelSelectionSchema,
} from './agent-creation-intent.js';
import { modelPinSchema } from './agent-model-pin.js';

/** Editable typing is distinct from a captured creation intent; it may be blank. */
export const firstUseDraftSchema = z.string().max(32_000);
export const firstUseStateSchema = z
  .object({
    profileId: runtimeIdSchema,
    firstRunId: runtimeIdSchema,
    revision: z.number().int().nonnegative().safe(),
    stage: z.enum(['returning', 'draft', 'captured', 'configured', 'agent_created', 'run_started']),
    draft: firstUseDraftSchema,
    intent: agentCreationIntentSchema.nullable(),
    selectedModel: creationModelSelectionSchema.nullable().optional(),
    /** Current utility-owned choices; display data, never setup authority. */
    runnablePersonalModels: z
      .array(modelPinSchema.extend({ providerId: runtimeProviderIdSchema }).strict())
      .optional(),
    recovered: z.boolean(),
    resetEnabled: z.boolean(),
    /** Transient command refusal alongside the unchanged saved state; never durable authority. */
    refusal: publicErrorSchema.optional(),
  })
  .strict();
export const firstUseMutationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('start-task'),
      revision: z.number().int().nonnegative().safe(),
      intentId: runtimeIdSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('create-agent'),
      revision: z.number().int().nonnegative().safe(),
      intentId: runtimeIdSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('select-model'),
      revision: z.number().int().nonnegative().safe(),
      providerId: runtimeProviderIdSchema,
      sourceId: runtimeIdSchema.optional(),
      modelId: runtimeModelIdSchema,
      effort: effortIdSchema.nullable().optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('configure'), revision: z.number().int().nonnegative().safe() })
    .strict(),
  z.object({ action: z.literal('stop'), operationId: runtimeIdSchema }).strict(),
  z.object({ action: z.literal('read') }).strict(),
  z
    .object({
      action: z.literal('save'),
      revision: z.number().int().nonnegative().safe(),
      draft: firstUseDraftSchema,
    })
    .strict(),
  z
    .object({ action: z.literal('capture'), revision: z.number().int().nonnegative().safe() })
    .strict(),
  z.object({ action: z.literal('edit'), revision: z.number().int().nonnegative().safe() }).strict(),
  z
    .object({ action: z.literal('reset'), revision: z.number().int().nonnegative().safe() })
    .strict(),
]);
export type FirstUseState = z.infer<typeof firstUseStateSchema>;
export type FirstUseMutation = z.infer<typeof firstUseMutationSchema>;
