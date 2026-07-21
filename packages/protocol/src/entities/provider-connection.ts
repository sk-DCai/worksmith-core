import { z } from 'zod';
import { providerKeyReferenceSchema } from '../runtime/provider-descriptor.js';
import { idSchema, isoTimestampSchema } from './common.js';
import { connectionStatusSchema } from './connection.js';

/**
 * Handle-only view of a stored model-provider credential. This is a distinct
 * store from `connectionSchema` (third-party-app OAuth); it never carries key
 * material — only the app-generated `keyReference` handle the trusted side
 * resolves through the credential vault. `baseUrl` is a non-secret,
 * trusted-side connection attribute for OpenAI-compatible/base-URL tiles.
 */
export const providerConnectionSchema = z
  .object({
    id: idSchema,
    providerId: idSchema,
    accountLabel: z.string().min(1),
    status: connectionStatusSchema,
    keyReference: providerKeyReferenceSchema,
    baseUrl: z.string().min(1).nullable(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type ProviderConnection = z.infer<typeof providerConnectionSchema>;
