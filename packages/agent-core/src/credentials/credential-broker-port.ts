// Provenance: ported from revsmith credentials/credential-broker-port.ts; runtime-neutral handle-only boundary retained.
import type { Result } from '../shared/result.js';
import type { CredentialRequest } from './credential-request.js';
import type { CredentialBrokerError, CredentialResult } from './credential-result.js';

export interface CredentialBrokerPort {
  requestCredential(
    request: CredentialRequest
  ): Promise<Result<CredentialResult, CredentialBrokerError>>;
  releaseLease(leaseId: string): Promise<Result<void, CredentialBrokerError>>;
}
