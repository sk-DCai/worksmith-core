// Provenance: ported from revsmith credentials/credential-type.ts; runtime-neutral credential categories retained.
import { z } from 'zod';

export const CredentialTypeSchema = z.enum([
  'oauth_app_connection',
  'api_key_provider',
  'os_keychain_secret',
  'env_var',
]);
export type CredentialType = z.infer<typeof CredentialTypeSchema>;
