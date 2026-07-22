import { z } from 'zod';
import { idSchema, isoTimestampSchema } from '../entities/common.js';
import { RUNTIME_LIMITS } from '../runtime/limits.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';

/** One installed model reported by a connected local provider. */
export const localModelSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    displayName: z.string().min(1).max(RUNTIME_LIMITS.modelIdCharacters),
  })
  .strict();
export type LocalModel = z.infer<typeof localModelSchema>;

/**
 * `stale` is an explicit last-known-good snapshot after a failed refresh;
 * `unavailable` never carries fabricated/static local choices.
 */
export const localModelDiscoverySchema = z
  .object({
    connectionId: idSchema,
    providerId: runtimeProviderIdSchema,
    status: z.enum(['fresh', 'stale', 'unavailable']),
    models: z.array(localModelSchema).max(512).readonly(),
    discoveredAt: isoTimestampSchema.nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status === 'unavailable') {
      if (value.models.length > 0 || value.discoveredAt !== null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Unavailable discovery is empty',
        });
      }
      return;
    }
    if (value.discoveredAt === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['discoveredAt'],
        message: 'Fresh and stale discoveries require an observation time',
      });
    }
    if (value.models.some((model) => model.providerId !== value.providerId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['models'],
        message: 'Every local model must belong to the discovered provider',
      });
    }
  });
export type LocalModelDiscovery = z.infer<typeof localModelDiscoverySchema>;
