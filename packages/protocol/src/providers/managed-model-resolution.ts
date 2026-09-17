import { z } from 'zod';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';

export const MANAGED_PROVIDER_ID = 'worksmith-managed';
export const CANONICAL_MANAGED_MODEL_ID = 'gpt-5.6-sol';
export const RETIRED_MANAGED_MODEL_IDS = [
  'anthropic/claude-sonnet-4.6',
  'anthropic/claude-haiku-4.5',
] as const;

export const retiredManagedModelIdSchema = z.enum(RETIRED_MANAGED_MODEL_IDS);
export type RetiredManagedModelId = z.infer<typeof retiredManagedModelIdSchema>;

/** Canonicalize only the two retired managed selections ruled by D-CT-45. */
export function resolveManagedModelId(providerId: string, modelId: string): string {
  const provider = runtimeProviderIdSchema.parse(providerId);
  const model = runtimeModelIdSchema.parse(modelId);
  return provider === MANAGED_PROVIDER_ID && retiredManagedModelIdSchema.safeParse(model).success
    ? CANONICAL_MANAGED_MODEL_ID
    : model;
}
