import { z } from 'zod';
import { isoTimestampSchema } from './common.js';

/** Kind names match the bot/workspace modality settings. */
export const managedModelKindSchema = z.enum([
  'chat',
  'image-gen',
  'video-gen',
  'tts',
  'stt',
  'music-gen',
]);
const managedModelRouteSchema = z.enum(['direct-bedrock', 'gateway']);
const availability = z.enum(['available', 'unavailable']);
const reason = z
  .enum([
    'gateway_key_missing',
    'no_gateway_models',
    'pricing_unavailable',
    'route_unavailable',
    'unsupported_operation',
  ])
  .nullable();
/** The vendor's published unit rates, preserved without inventing missing prices. */
export const gatewayPricingSchema = z
  .object({
    source: z.literal('https://ai-gateway.vercel.sh/v1/models'),
    observedAt: isoTimestampSchema,
    recheckAfter: isoTimestampSchema,
    rates: z.record(z.unknown()),
  })
  .strict();
export const managedKindModelSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(160),
    creator: z.string().min(1).max(64),
    kind: managedModelKindSchema,
    route: managedModelRouteSchema,
    capabilities: z
      .object({
        tools: z.boolean(),
        reasoningEfforts: z.array(z.string().min(1).max(32)).max(16),
        inputModalities: z.array(z.string().min(1).max(32)).max(16),
        contextWindow: z.number().int().nonnegative().safe(),
        maxOutputTokens: z.number().int().nonnegative().safe(),
        media: z.record(z.unknown()).optional(),
      })
      .strict(),
    pricing: gatewayPricingSchema,
    availability,
    reason,
  })
  .strict()
  .superRefine((row, ctx) => {
    if ((row.availability === 'available') !== (row.reason === null))
      ctx.addIssue({ code: 'custom', message: 'Model availability requires an explicit reason' });
  });
export const managedKindCatalogueSchema = z
  .object({
    kind: managedModelKindSchema,
    availability,
    reason,
    models: z.array(managedKindModelSchema).max(128),
  })
  .strict()
  .superRefine((row, ctx) => {
    if (
      row.models.some((model) => model.kind !== row.kind) ||
      new Set(row.models.map((model) => model.id)).size !== row.models.length ||
      (row.availability === 'available') !==
        row.models.some((model) => model.availability === 'available') ||
      (row.availability === 'available') !== (row.reason === null)
    )
      ctx.addIssue({ code: 'custom', message: 'Inconsistent kind catalogue' });
  });
export type ManagedModelKind = z.infer<typeof managedModelKindSchema>;
export type ManagedKindModel = z.infer<typeof managedKindModelSchema>;
export type GatewayPricing = z.infer<typeof gatewayPricingSchema>;
