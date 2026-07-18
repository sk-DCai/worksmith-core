// Provenance: ported from revsmith credentials/credential-request.ts; org tenancy removed and employee renamed to agent.
import { z } from 'zod';

import { CredentialTypeSchema } from './credential-type.js';

const CredentialScopeSchema = z
  .object({
    agentId: z.string().min(1).max(128),
    runId: z.string().min(1).max(128),
    toolName: z.string().max(128).optional(),
    resource: z.string().max(256).optional(),
  })
  .strict();

const MetadataSchema = z
  .record(z.string().max(64), z.string().max(512))
  .refine((value) => Object.keys(value).length <= 16, {
    message: 'metadata may contain at most 16 keys',
  });

export const CredentialRequestSchema = z
  .object({
    type: CredentialTypeSchema,
    requestId: z.string().min(1).max(256),
    scope: CredentialScopeSchema,
    metadata: MetadataSchema.optional(),
  })
  .strict();
export type CredentialRequest = z.infer<typeof CredentialRequestSchema>;
