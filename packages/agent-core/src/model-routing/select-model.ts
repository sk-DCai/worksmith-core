import { z } from 'zod';

import { type ModelCapabilities, ModelCapabilitiesSchema } from './model-capabilities.js';

export const ModelTaskKindSchema = z.enum(['chat', 'plan', 'summary', 'tool_assist']);
export type ModelTaskKind = z.infer<typeof ModelTaskKindSchema>;

export const MediaKindSchema = z.enum(['image', 'file', 'audio']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export interface ChosenModel {
  readonly modelId: string;
  readonly capabilities: ModelCapabilities;
}

export const ModelRoutingPolicySchema = z
  .object({
    defaultModelByTask: z
      .object({
        chat: z.string().min(1),
        plan: z.string().min(1),
        summary: z.string().min(1),
        tool_assist: z.string().min(1),
      })
      .strict(),
    candidateModelIds: z.array(z.string().min(1)).readonly(),
    capabilitiesByModelId: z.record(z.string().min(1), ModelCapabilitiesSchema),
  })
  .strict();
export type ModelRoutingPolicy = z.infer<typeof ModelRoutingPolicySchema>;

function supports(capabilities: ModelCapabilities, required: readonly MediaKind[]): boolean {
  return required.every((kind) => capabilities[kind]);
}

function choose(policy: ModelRoutingPolicy, modelId: string): ChosenModel {
  const capabilities = policy.capabilitiesByModelId[modelId];
  if (!capabilities) {
    throw new Error(`model is not configured in routing policy: ${modelId}`);
  }
  return { modelId, capabilities };
}

export function selectModel(input: {
  readonly policy: ModelRoutingPolicy;
  readonly taskKind: ModelTaskKind;
  readonly hintedModelId?: string;
  readonly requiredMediaKinds?: readonly MediaKind[];
}): ChosenModel {
  const policy = ModelRoutingPolicySchema.parse(input.policy);
  const taskKind = ModelTaskKindSchema.parse(input.taskKind);
  const required = z.array(MediaKindSchema).parse(input.requiredMediaKinds ?? []);
  if (input.hintedModelId) {
    const hinted = choose(policy, input.hintedModelId);
    if (!supports(hinted.capabilities, required)) {
      throw new Error(`hinted model lacks required media: ${required.join(',')}`);
    }
    return hinted;
  }
  const defaultModel = choose(policy, policy.defaultModelByTask[taskKind]);
  if (supports(defaultModel.capabilities, required)) return defaultModel;
  for (const modelId of policy.candidateModelIds) {
    const candidate = choose(policy, modelId);
    if (supports(candidate.capabilities, required)) return candidate;
  }
  throw new Error(`no configured model supports required media: ${required.join(',')}`);
}
