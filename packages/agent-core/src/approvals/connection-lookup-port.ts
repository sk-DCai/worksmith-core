// Provenance: ported from revsmith approvals/connection-lookup-port.ts; org tenancy removed and employee renamed to agent.
import { z } from 'zod';

import type { Result } from '../shared/result.js';

export const ConnectionStatusSchema = z.enum([
  'active',
  'pending',
  'missing',
  'expired',
  'revoked',
]);
export type ConnectionStatus = z.infer<typeof ConnectionStatusSchema>;

export const ConnectionLookupQuerySchema = z
  .object({
    agentId: z.string().min(1).max(128),
    appSlug: z.string().min(1).max(64),
  })
  .strict();
export type ConnectionLookupQuery = z.infer<typeof ConnectionLookupQuerySchema>;

export const ConnectionLookupResultSchema = z
  .object({
    appSlug: z.string().min(1).max(64),
    connectionId: z.string().min(1).max(128),
    status: ConnectionStatusSchema,
    scopes: z.array(z.string().min(1).max(128)).max(64),
    providerConnectedAccountId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type ConnectionLookupResult = z.infer<typeof ConnectionLookupResultSchema>;

export const ConnectionLookupErrorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('validation'), message: z.string().max(500) }).strict(),
  z.object({ kind: z.literal('not_found'), message: z.string().max(500) }).strict(),
  z.object({ kind: z.literal('internal'), message: z.string().max(500) }).strict(),
]);
export type ConnectionLookupError = z.infer<typeof ConnectionLookupErrorSchema>;

export interface ConnectionLookupPort {
  lookup(
    query: ConnectionLookupQuery
  ): Promise<Result<ConnectionLookupResult | null, ConnectionLookupError>>;
}
