import { z } from 'zod';
import {
  connectionStatusSchema,
  modelSourcesReadModelSchema,
  providerConnectionSchema,
  quotaProbeReceiptSchema,
  refreshSourceQuotaRequestSchema,
  setAgentModelPinRequestSchema,
  setSourceFallbackRequestSchema,
  setWorkspaceModelDefaultRequestSchema,
} from '../entities/index.js';
import {
  localModelDiscoverySchema,
  modelCatalogEntrySchema,
  providerSchema,
} from '../providers/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { defineChannel } from './channel.js';

/**
 * The `models` namespace — provider tiles, the static catalog, handle-only
 * credential rows, and (W4) the SOURCE model that sits on top of them.
 *
 * Declared as its own module rather than inline in `channel-map.ts` for the
 * reason `workspace-channels.ts` already documents: that file is on the
 * line-ceiling grandfather list, and a namespace that grows through W4 belongs
 * where it can grow. Moving the existing seven channels here alongside the three
 * new ones keeps ONE home for the namespace rather than half in each file.
 *
 * KEY MATERIAL. `connectProvider` carries the only plaintext-key field in the
 * entire channel map, and it terminates in MAIN, which immediately wraps the key
 * with secure storage and returns only the handle-bearing connection. Every
 * other channel here is handle-only: a `key` field is unrepresentable on any of
 * them (all requests are `.strict()`).
 */

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

/**
 * The USER-pasted key value. The field is OPTIONAL: it is present only for a
 * keyed provider — a keyless local provider (e.g. Ollama) omits it entirely, so
 * main skips secure storage for that connection. The raw byte cap on the request
 * bounds the overall size; the length bound here rejects a degenerate empty
 * value (an omitted key is expressed by absence, never an empty string) while
 * leaving per-provider minimum-length validation to the client form (registry
 * `minKeyLength`). The key never enters renderer state, a descriptor, or a
 * connection response — only the resulting handle returns.
 */
const providerKeyInputSchema = z.string().min(1).max(RUNTIME_LIMITS.requestBytes);

/** A non-secret, trusted-side base URL for OpenAI-compatible/base-URL tiles. */
const providerBaseUrlSchema = z.string().min(1).max(2_048);

const connectionIdSchema = runtimeIdSchema;

export const modelsChannels = {
  listProviders: defineChannel({
    request: z.undefined(),
    response: responseCap(z.array(providerSchema).max(1_000), 'Provider-tile response'),
  }),
  listConnections: defineChannel({
    request: z.undefined(),
    response: responseCap(
      z.array(providerConnectionSchema).max(1_000),
      'Provider-connection-list response'
    ),
  }),
  connectProvider: defineChannel({
    request: requestCap(
      z
        .object({
          providerId: runtimeProviderIdSchema,
          accountLabel: z.string().min(1).max(256),
          baseUrl: providerBaseUrlSchema.optional(),
          key: providerKeyInputSchema.optional(),
        })
        .strict(),
      'Connect-provider request'
    ),
    response: publicResponseSchema(z.object({ connection: providerConnectionSchema }).strict()),
  }),
  disconnectProvider: defineChannel({
    request: requestCap(
      z.object({ connectionId: connectionIdSchema }).strict(),
      'Disconnect-provider request'
    ),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  testConnection: defineChannel({
    request: requestCap(
      z.object({ connectionId: connectionIdSchema }).strict(),
      'Test-connection request'
    ),
    response: publicResponseSchema(z.object({ status: connectionStatusSchema }).strict()),
  }),
  listCatalog: defineChannel({
    request: z.undefined(),
    response: responseCap(z.array(modelCatalogEntrySchema).max(1_000), 'Model-catalog response'),
  }),
  listLocalModels: defineChannel({
    request: requestCap(
      z.object({ connectionId: connectionIdSchema }).strict(),
      'Local-model-list request'
    ),
    response: publicResponseSchema(localModelDiscoverySchema),
  }),

  /**
   * W4 — the SOURCES read model (plan §7 W4 Contracts).
   *
   * ONE read, carrying the source rows, every agent's pins, and the workspace
   * defaults together. Split across three channels, the picker would have to
   * join them client-side at three different moments, and the state it renders
   * between the first and the third answer is a picker showing an inherited
   * default that has already been overridden. The join is the answer, so the
   * answer carries it.
   *
   * `runtime_unavailable` until the W4 relay lands — `TODO(W4:sources-relay)`.
   */
  listSources: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(modelSourcesReadModelSchema),
  }),
  /**
   * Set or clear ONE agent's pin for ONE capability. The response is the whole
   * updated read model for the same reason `setSuspension` returns the whole
   * reason set: a caller that clears a pin has to see which default it fell back
   * to, and re-deriving that client-side is how the picker and the Overview card
   * end up disagreeing about what an agent is running.
   */
  setAgentPin: defineChannel({
    request: requestCap(setAgentModelPinRequestSchema, 'Set-agent-model-pin request'),
    response: publicResponseSchema(modelSourcesReadModelSchema),
  }),
  /** Set or clear ONE workspace default. Per-capability, never a whole-map write. */
  setWorkspaceDefault: defineChannel({
    request: requestCap(
      setWorkspaceModelDefaultRequestSchema,
      'Set-workspace-model-default request'
    ),
    response: publicResponseSchema(modelSourcesReadModelSchema),
  }),
  setSourceFallback: defineChannel({
    request: requestCap(setSourceFallbackRequestSchema, 'Set-source-fallback request'),
    response: publicResponseSchema(modelSourcesReadModelSchema),
  }),
  /**
   * Renderer callers may ASK main to refresh. They cannot submit quota facts:
   * only main's trusted usage probe can use the utility-private persistence arm.
   */
  refreshSourceQuota: defineChannel({
    request: requestCap(refreshSourceQuotaRequestSchema, 'Refresh-source-quota request'),
    response: publicResponseSchema(
      z.object({ readModel: modelSourcesReadModelSchema, probe: quotaProbeReceiptSchema }).strict()
    ),
  }),
} as const;
