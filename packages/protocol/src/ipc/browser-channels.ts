import { z } from 'zod';
import { publicResponseSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/index.js';
import {
  BROWSER_URL_MAX_LENGTH,
  browserNavigationAckSequenceSchema,
  browserNavigationResultSchema,
  browserViewportBoundsSchema,
} from './browser-navigation.js';
import { defineChannel } from './channel.js';

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);
/**
 * The built-in browser side panel (spec 04 §5c; QA remediation #4). Both
 * channels terminate in MAIN, which owns the isolated guest surface and the
 * navigation policy: the renderer sends the raw typed input, main normalizes
 * and validates it (http/https only, `resolveBrowserNavigationTarget`) and
 * answers with the honest outcome — loaded, blocked, or failed. The renderer
 * never gets to claim a navigation happened; only main's verdict does.
 * `setViewport` mirrors the panel's content-area geometry so main can place
 * the guest view; no page content crosses in either direction.
 */
export const browserChannels = {
  navigate: defineChannel({
    request: requestCap(
      z.object({ url: z.string().min(1).max(BROWSER_URL_MAX_LENGTH) }).strict(),
      'Browser-navigate request'
    ),
    response: publicResponseSchema(browserNavigationResultSchema),
  }),
  setViewport: defineChannel({
    request: requestCap(
      z
        .object({
          bounds: browserViewportBoundsSchema,
          visible: z.boolean(),
          navigationSequence: browserNavigationAckSequenceSchema,
        })
        .strict(),
      'Browser-viewport request'
    ),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
} as const;
