import { describe, expect, it } from 'vitest';
import type { CredentialRequest } from '../credential-request.js';
import { createInMemoryCredentialBroker } from '../in-memory-credential-broker.js';

function request(overrides: Partial<CredentialRequest> = {}): CredentialRequest {
  return {
    type: 'oauth_app_connection',
    requestId: 'request-1',
    scope: { agentId: 'agent-1', runId: 'run-1' },
    ...overrides,
  };
}

describe('createInMemoryCredentialBroker', () => {
  it('is idempotent, scopes leases to agents, and releases once', async () => {
    let sequence = 0;
    const broker = createInMemoryCredentialBroker({
      clock: () => 1_000,
      ttlMs: 500,
      idFactory: () => {
        sequence += 1;
        return `id-${sequence}`;
      },
    });
    const first = await broker.requestCredential(request());
    const second = await broker.requestCredential(request());
    expect(second).toEqual(first);
    expect(sequence).toBe(1);

    const lease = await broker.requestCredential(
      request({ type: 'env_var', requestId: 'request-2' })
    );
    expect(lease).toMatchObject({
      ok: true,
      value: {
        kind: 'token_lease',
        scope: 'agent-1:run-1',
        expiresAt: 1_500,
      },
    });
    if (!lease.ok || lease.value.kind !== 'token_lease') return;
    expect(await broker.releaseLease(lease.value.leaseId)).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await broker.releaseLease(lease.value.leaseId)).ok).toBe(false);
  });

  it('validates requests and honors the allow list', async () => {
    const broker = createInMemoryCredentialBroker({
      allowList: new Set(['oauth_app_connection']),
    });
    const invalid = await broker.requestCredential({
      ...request(),
      requestId: '',
    });
    expect(invalid.ok).toBe(false);

    const denied = await broker.requestCredential(
      request({ type: 'env_var', requestId: 'request-env' })
    );
    expect(denied).toMatchObject({
      ok: true,
      value: { kind: 'denied', code: 'credential_type_not_allowed' },
    });
  });
});
