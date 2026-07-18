// Provenance: ported from revsmith credentials/in-memory-credential-broker.ts; org tenancy removed and employee renamed to agent.
import { immutableSnapshot } from '../shared/immutable-snapshot.js';
import { err, ok, type Result } from '../shared/result.js';
import type { CredentialBrokerPort } from './credential-broker-port.js';
import { type CredentialRequest, CredentialRequestSchema } from './credential-request.js';
import {
  type CredentialBrokerError,
  type CredentialResult,
  CredentialResultSchema,
} from './credential-result.js';
import type { CredentialType } from './credential-type.js';

const DEFAULT_TTL_MS = 5 * 60 * 1_000;
const SCOPED_CLIENT_TYPES: ReadonlySet<CredentialType> = new Set([
  'oauth_app_connection',
  'api_key_provider',
]);

export interface InMemoryCredentialBrokerOptions {
  readonly allowList?: ReadonlySet<CredentialType>;
  readonly clock?: () => number;
  readonly ttlMs?: number;
  readonly idFactory?: () => string;
}

function defaultIdFactory(): string {
  return globalThis.crypto.randomUUID();
}

function buildResult(
  request: CredentialRequest,
  now: number,
  ttlMs: number,
  idFactory: () => string
): CredentialResult {
  const expiresAt = now + ttlMs;
  return CredentialResultSchema.parse(
    SCOPED_CLIENT_TYPES.has(request.type)
      ? {
          kind: 'scoped_client',
          clientId: `in-memory-${idFactory()}`,
          expiresAt,
        }
      : {
          kind: 'token_lease',
          leaseId: `in-memory-${idFactory()}`,
          scope: `${request.scope.agentId}:${request.scope.runId}`,
          expiresAt,
        }
  );
}

function cacheResult(
  cache: Map<string, CredentialResult>,
  requestId: string,
  result: CredentialResult
): CredentialResult {
  const snapshot = immutableSnapshot(CredentialResultSchema.parse(result));
  cache.set(requestId, snapshot);
  return immutableSnapshot(snapshot);
}

export function createInMemoryCredentialBroker(
  options: InMemoryCredentialBrokerOptions = {}
): CredentialBrokerPort {
  const clock = options.clock ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const idFactory = options.idFactory ?? defaultIdFactory;
  const cache = new Map<string, CredentialResult>();
  const issuedHandles = new Set<string>();

  return {
    async requestCredential(raw): Promise<Result<CredentialResult, CredentialBrokerError>> {
      const parsed = CredentialRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return err({ kind: 'validation', message: parsed.error.message });
      }
      const cached = cache.get(parsed.data.requestId);
      if (cached !== undefined) return ok(immutableSnapshot(cached));

      if (options.allowList !== undefined && !options.allowList.has(parsed.data.type)) {
        const denied: CredentialResult = {
          kind: 'denied',
          code: 'credential_type_not_allowed',
          reason: `credential type '${parsed.data.type}' is not in this broker's allow-list`,
        };
        return ok(cacheResult(cache, parsed.data.requestId, denied));
      }

      let result: CredentialResult;
      try {
        result = buildResult(parsed.data, clock(), ttlMs, idFactory);
      } catch (cause) {
        return err({
          kind: 'internal',
          message: cause instanceof Error ? cause.message : 'credential creation failed',
        });
      }
      if (result.kind === 'scoped_client') issuedHandles.add(result.clientId);
      if (result.kind === 'token_lease') issuedHandles.add(result.leaseId);
      return ok(cacheResult(cache, parsed.data.requestId, result));
    },
    async releaseLease(leaseId): Promise<Result<void, CredentialBrokerError>> {
      if (!issuedHandles.has(leaseId)) {
        return err({
          kind: 'not_found',
          message: `no active lease with id '${leaseId}'`,
        });
      }
      issuedHandles.delete(leaseId);
      return ok(undefined);
    },
  };
}
