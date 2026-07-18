import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/common.js';

export const providerSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    displayName: z.string().min(1),
    aliases: z.array(z.string().min(1)).readonly(),
    openRouterPrefixes: z.array(z.string().min(1)).readonly(),
    requiresApiKey: z.boolean(),
    localOnly: z.boolean(),
    color: z.string().regex(/^#[\da-f]{6}$/i),
    keyPrefix: z.string(),
    minKeyLength: nonnegativeSafeIntegerSchema,
    keyPlaceholder: z.string(),
    tileOnly: z.boolean().optional(),
  })
  .readonly();
export type Provider = z.infer<typeof providerSchema>;

const normalizeProviderIdentifier = (identifier: string): string =>
  identifier
    .toLowerCase()
    .trim()
    .replace(/[\s._-]+/g, '');

export const providerRegistrySchema = z
  .array(providerSchema)
  .readonly()
  .superRefine((providers, context) => {
    providers.forEach(({ id, aliases }, providerIndex) => {
      const identifiers = [id, ...aliases].map(normalizeProviderIdentifier);
      const priorIdentifiers = providers
        .slice(0, providerIndex)
        .flatMap((provider) => [provider.id, ...provider.aliases])
        .map(normalizeProviderIdentifier);

      if (identifiers.some((identifier) => priorIdentifiers.includes(identifier))) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Provider ids and aliases must be unique across providers',
        });
      }
    });
  });
export type ProviderRegistry = z.infer<typeof providerRegistrySchema>;
