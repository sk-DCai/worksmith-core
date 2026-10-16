import { z } from 'zod';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from './provider-descriptor.js';

/**
 * The six things an agent can ask a model to do. `chat` is the main
 * conversational model — the provider/model pair every agent already carries
 * as its default; the other five are the media modalities from the agent
 * bundle (INTENT §2: an agent is a bundle of many models, and the provider
 * mark on a row represents the MAIN model only).
 */
export const modalitySchema = z.enum(['chat', 'image-gen', 'video-gen', 'tts', 'stt', 'music-gen']);
export type Modality = z.infer<typeof modalitySchema>;

export const MODALITIES = modalitySchema.options;

/** The modalities an agent configures beyond its main chat pair. */
export const mediaModalitySchema = z.enum(['image-gen', 'video-gen', 'tts', 'stt', 'music-gen']);
export type MediaModality = z.infer<typeof mediaModalitySchema>;

export const MEDIA_MODALITIES = mediaModalitySchema.options;

/** An explicit provider+model pair serving one modality. */
export const modalitySelectionSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
  })
  .strict()
  .readonly();
export type ModalitySelection = z.infer<typeof modalitySelectionSchema>;

/**
 * Per-agent media matrix. `chat` never appears here — the main pair lives in
 * the agent's existing `defaultProviderId`/`defaultModelId` fields and stays
 * the single source for it (D-55). A missing entry means "inherit": resolve
 * through the workspace defaults for that modality, or land on an honest
 * absence when none exists there either.
 */
export const agentModalityMatrixSchema = z
  .object({
    'image-gen': modalitySelectionSchema.optional(),
    'video-gen': modalitySelectionSchema.optional(),
    tts: modalitySelectionSchema.optional(),
    stt: modalitySelectionSchema.optional(),
    'music-gen': modalitySelectionSchema.optional(),
  })
  .strict()
  .readonly();
export type AgentModalityMatrix = z.infer<typeof agentModalityMatrixSchema>;

/** Workspace-level defaults per media modality — the inherit target. */
export const workspaceModalityDefaultsSchema = agentModalityMatrixSchema;
export type WorkspaceModalityDefaults = z.infer<typeof workspaceModalityDefaultsSchema>;

/**
 * Which modalities a provider row can serve. Chat is implied for every
 * dispatchable row today; media support is DECLARED by the row, never sniffed
 * from vendor behavior — an undeclared modality is unavailable even if the
 * vendor would happen to answer.
 */
export const providerModalitySupportSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modalities: z.array(modalitySchema).nonempty().readonly(),
  })
  .strict()
  .readonly();
export type ProviderModalitySupport = z.infer<typeof providerModalitySupportSchema>;

export type ModalityResolution =
  | { kind: 'agent'; selection: ModalitySelection }
  | { kind: 'inherited'; selection: ModalitySelection }
  | { kind: 'unavailable'; modality: MediaModality };

/**
 * Resolve one media modality for an agent. Absence is an honest
 * `unavailable`, never a silent fallback to the chat model — a capability the
 * user has not configured must read as missing, mirroring the provider-rows
 * honest-absence rule.
 */
export function resolveMediaModality(
  modality: MediaModality,
  agentMatrix: AgentModalityMatrix,
  workspaceDefaults: WorkspaceModalityDefaults
): ModalityResolution {
  const own = agentMatrix[modality];
  if (own) {
    return { kind: 'agent', selection: own };
  }
  const inherited = workspaceDefaults[modality];
  if (inherited) {
    return { kind: 'inherited', selection: inherited };
  }
  return { kind: 'unavailable', modality };
}
