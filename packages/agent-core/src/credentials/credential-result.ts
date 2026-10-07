// Provenance: ported from revsmith credentials/credential-result.ts; raw secrets remain excluded from every result.
import { z } from 'zod';

import { positiveSafeIntegerSchema } from '../shared/integer-schemas.js';

const MetadataSchema = z
  .record(z.string().max(64), z.string().max(512))
  .refine((value) => Object.keys(value).length <= 16, {
    message: 'metadata may contain at most 16 keys',
  });

export const CredentialResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('scoped_client'),
      clientId: z.string().min(1).max(256),
      expiresAt: positiveSafeIntegerSchema,
      metadata: MetadataSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('token_lease'),
      leaseId: z.string().min(1).max(256),
      scope: z.string().min(1).max(256),
      expiresAt: positiveSafeIntegerSchema,
      metadata: MetadataSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('denied'),
      code: z.string().min(1).max(64),
      reason: z.string().max(1_000),
    })
    .strict(),
]);
export type CredentialResult = z.infer<typeof CredentialResultSchema>;

export const CredentialBrokerErrorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('validation'), message: z.string().max(1_000) }).strict(),
  z.object({ kind: z.literal('not_found'), message: z.string().max(1_000) }).strict(),
  z.object({ kind: z.literal('expired'), message: z.string().max(1_000) }).strict(),
  z.object({ kind: z.literal('internal'), message: z.string().max(1_000) }).strict(),
]);
export type CredentialBrokerError = z.infer<typeof CredentialBrokerErrorSchema>;
