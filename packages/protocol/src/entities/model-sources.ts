import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { RUNTIME_LIMITS } from '../runtime/limits.js';
import {
  type AgentModalityMatrix,
  agentModalityMatrixSchema,
  mediaModalitySchema,
  modalitySelectionSchema,
  type WorkspaceModalityDefaults,
  workspaceModalityDefaultsSchema,
} from '../runtime/modality.js';
import { type MusicAvailability, musicAvailabilitySchema } from '../runtime/music.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { agentActivityModelSchema } from './agent-activity-model.js';
import { agentModelPinSchema, workspaceToolDefaultsSchema } from './agent-model-pin.js';
import { type BotKindDefaults, botKindDefaultsSchema } from './bot-kind-defaults.js';
import { idSchema } from './common.js';
import {
  type InferenceSource,
  inferenceSourceSchema,
  modelCapabilitySchema,
  sourceFallbackPolicySchema,
  sourceKindSchema,
} from './inference-source.js';
import { workspaceDefaultPinsSchema, workspaceRunSourceSchema } from './workspace-settings.js';

/** A validated model choice attached to one adopted source. */
export const sourceModelChoiceSchema = z
  .object({
    modelId: runtimeModelIdSchema,
    displayName: z.string().min(1).max(RUNTIME_LIMITS.modelIdCharacters),
    allowedEfforts: z.array(effortIdSchema).max(16),
    image: z.boolean(),
    audio: z.boolean(),
  })
  .strict();
export type SourceModelChoice = z.infer<typeof sourceModelChoiceSchema>;

export const sourceUseSchema = z
  .object({
    agentId: idSchema,
    capability: modelCapabilitySchema,
    inherited: z.boolean(),
  })
  .strict();
export type SourceUse = z.infer<typeof sourceUseSchema>;

/** The durable source plus every fact the picker must not re-derive. */
export type ModelSourceView = InferenceSource & {
  readonly models: readonly SourceModelChoice[];
  readonly selectable: boolean;
  readonly unavailableReason: string | null;
  /** Durable declaration eligibility; unlike selectable, ignores transient freeze/cooldown. */
  readonly fallbackCapabilities: readonly z.infer<typeof modelCapabilitySchema>[];
  readonly quotaRefreshSupported: boolean;
  readonly usedBy: readonly SourceUse[];
};
export const modelSourceViewSchema = inferenceSourceSchema
  .extend({
    models: z.array(sourceModelChoiceSchema).max(1_000),
    selectable: z.boolean(),
    unavailableReason: z.string().min(1).max(512).nullable(),
    fallbackCapabilities: z.array(modelCapabilitySchema).max(2),
    quotaRefreshSupported: z.boolean(),
    usedBy: z.array(sourceUseSchema).max(20_000),
  })
  .strict()
  .superRefine((source, context) => {
    if (source.selectable === (source.unavailableReason !== null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unavailableReason'],
        message: source.selectable
          ? 'A selectable source cannot carry an unavailable reason.'
          : 'An unselectable source must explain why it is unavailable.',
      });
    }
    if (new Set(source.fallbackCapabilities).size !== source.fallbackCapabilities.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fallbackCapabilities'],
        message: 'Fallback capabilities must be unique.',
      });
    }
  }) as unknown as z.ZodType<ModelSourceView>;

/** A source row the Add-source disclosure can show without making it clickable. */
export interface SourceAdoptionOption {
  readonly id: string;
  readonly providerId: z.infer<typeof runtimeProviderIdSchema> | null;
  readonly label: string;
  readonly kind: z.infer<typeof sourceKindSchema>;
  readonly models: readonly SourceModelChoice[];
  readonly adoptable: boolean;
  readonly disabledReason: string | null;
}
export const sourceAdoptionOptionSchema = z
  .object({
    id: idSchema,
    providerId: runtimeProviderIdSchema.nullable(),
    label: z.string().min(1).max(128),
    kind: sourceKindSchema,
    models: z.array(sourceModelChoiceSchema).max(1_000),
    adoptable: z.boolean(),
    disabledReason: z.string().min(1).max(512).nullable(),
  })
  .strict()
  .superRefine((option, context) => {
    if (option.adoptable === (option.disabledReason !== null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['disabledReason'],
        message: option.adoptable
          ? 'An adoptable source cannot carry a disabled reason.'
          : 'A disabled source must explain why it cannot be adopted.',
      });
    }
  }) as unknown as z.ZodType<SourceAdoptionOption>;

/**
 * Per-agent media matrices, keyed by agent id (L0 seam; D-55). An agent that
 * pins nothing is ABSENT rather than mapped to `{}` — the read model answers
 * "what did this agent override?", so an empty entry would be noise.
 *
 * Media pins ride the SOURCE read model rather than the agent entity for the
 * same reason `pins` does: per-agent model configuration is the picker's
 * business, not that of every surface which renders an agent's identity.
 */
const agentModalityMatricesSchema = z.record(idSchema, agentModalityMatrixSchema);

/** ONE renderer read model for sources, pins, defaults, workspace tools and Add-source truth. */
export interface ModelSourcesReadModel {
  readonly kindDefaults?: BotKindDefaults;
  readonly sources: readonly ModelSourceView[];
  readonly pins: readonly z.infer<typeof agentModelPinSchema>[];
  /** Absent only on an older transport; new writers always include this list. */
  readonly activityModels?: readonly z.infer<typeof agentActivityModelSchema>[];
  readonly workspaceRunSource?: z.infer<typeof workspaceRunSourceSchema> | null;
  readonly workspaceSettingsVersion?: number;
  readonly runSourceStatus?:
    | 'legacy'
    | 'ready'
    | 'own-provider-not-connected'
    | 'model-required'
    | 'source-unavailable';
  readonly workspaceDefaults: z.infer<typeof workspaceDefaultPinsSchema> | null;
  readonly toolDefaults: z.infer<typeof workspaceToolDefaultsSchema>;
  readonly addOptions: readonly SourceAdoptionOption[];
  /** Per-agent MEDIA pins; agents that pin nothing are absent. */
  readonly agentModalities: Readonly<Record<string, AgentModalityMatrix>>;
  /** The workspace media defaults every unpinned agent inherits. */
  readonly modalityDefaults: WorkspaceModalityDefaults;
  /** Present on B15-capable transports; absent means availability has not been read. */
  readonly music?: MusicAvailability;
}
export const modelSourcesReadModelSchema = z
  .object({
    kindDefaults: botKindDefaultsSchema.optional(),
    sources: z.array(modelSourceViewSchema).max(1_000),
    pins: z.array(agentModelPinSchema).max(10_000),
    activityModels: z.array(agentActivityModelSchema).max(20_000).default([]),
    workspaceRunSource: workspaceRunSourceSchema.nullable().optional(),
    workspaceSettingsVersion: z.number().int().positive().optional(),
    runSourceStatus: z
      .enum([
        'legacy',
        'ready',
        'own-provider-not-connected',
        'model-required',
        'source-unavailable',
      ])
      .optional(),
    workspaceDefaults: workspaceDefaultPinsSchema.nullable(),
    toolDefaults: workspaceToolDefaultsSchema,
    addOptions: z.array(sourceAdoptionOptionSchema).max(1_000),
    agentModalities: agentModalityMatricesSchema,
    modalityDefaults: workspaceModalityDefaultsSchema,
    music: musicAvailabilitySchema.optional(),
  })
  .strict() as unknown as z.ZodType<ModelSourcesReadModel>;

/**
 * Set or CLEAR one agent's pin for ONE media modality. Per-modality, never a
 * whole-matrix write — a whole-map write is how changing the image model
 * silently reverts somebody's speech model. `null` is the picker's
 * `Inherit — <workspace default>` choice and deletes the entry, keeping
 * inheritance a single representable state.
 */
export const setAgentModalityRequestSchema = z
  .object({
    agentId: idSchema,
    modality: mediaModalitySchema,
    selection: modalitySelectionSchema.nullable(),
  })
  .strict();
export type SetAgentModalityRequest = z.infer<typeof setAgentModalityRequestSchema>;

/** Set or clear ONE workspace media default. Per-modality, for the same reason. */
export const setWorkspaceModalityRequestSchema = z
  .object({ modality: mediaModalitySchema, selection: modalitySelectionSchema.nullable() })
  .strict();
export type SetWorkspaceModalityRequest = z.infer<typeof setWorkspaceModalityRequestSchema>;

export const setSourceFallbackRequestSchema = z
  .object({ sourceId: idSchema, fallback: sourceFallbackPolicySchema.nullable() })
  .strict()
  .superRefine((request, context) => {
    if (request.fallback === null) return;
    for (const [capability, chain] of Object.entries(request.fallback)) {
      chain.to.forEach((target, index) => {
        if (target.modelId !== undefined) return;
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fallback', capability, 'to', index, 'modelId'],
          message: 'A public fallback declaration must name the exact target model.',
        });
      });
    }
  });
export type SetSourceFallbackRequest = z.infer<typeof setSourceFallbackRequestSchema>;

export const refreshSourceQuotaRequestSchema = z.object({ sourceId: idSchema }).strict();
export type RefreshSourceQuotaRequest = z.infer<typeof refreshSourceQuotaRequestSchema>;

export const QUOTA_PROBE_OUTCOMES = ['refreshed', 'cleared', 'preserved', 'unsupported'] as const;
export const quotaProbeReceiptSchema = z
  .object({
    outcome: z.enum(QUOTA_PROBE_OUTCOMES),
    message: z.string().min(1).max(512),
  })
  .strict();
export type QuotaProbeReceipt = z.infer<typeof quotaProbeReceiptSchema>;
