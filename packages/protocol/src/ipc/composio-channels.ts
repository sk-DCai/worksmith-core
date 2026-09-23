import { z } from 'zod';
import { publicResponseSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

/**
 * The workspace's Composio API key (D-A11; lane B4's backend, wired in Wave
 * C's integration). Like `models.connectProvider`, `setKey` carries a
 * plaintext secret and TERMINATES IN MAIN, which wraps it with `safeStorage`
 * and answers with nothing but "there is now a key".
 *
 * NOTHING READS THE KEY BACK. There is no `getKey` and there must never be
 * one: a key a surface can render — even masked — is a key that reaches a
 * screenshot. `getStatus` answers the only two bits any surface needs, and
 * `encryptionAvailable` is what lets a card say "secure storage is locked"
 * instead of failing a save with no explanation.
 *
 * `configured` means the VAULT holds a key. An environment-supplied
 * `COMPOSIO_API_KEY` is a separate, equally valid source that this channel
 * neither sees nor owns, so a `false` here does not mean the app is offline —
 * the surfaces say exactly that.
 */
const composioChannelDefinitions = {
  getStatus: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ configured: z.boolean(), encryptionAvailable: z.boolean() }).strict()
    ),
  }),
  setKey: defineChannel({
    request: requestCap(
      z.object({ apiKey: z.string().min(1).max(512) }).strict(),
      'Composio-key request'
    ),
    response: publicResponseSchema(z.object({ configured: z.literal(true) }).strict()),
  }),
  clearKey: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ configured: z.literal(false) }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const composioChannels: Readonly<typeof composioChannelDefinitions> =
  composioChannelDefinitions;
