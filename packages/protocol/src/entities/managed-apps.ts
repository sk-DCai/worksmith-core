import { z } from 'zod';
import { APP_LIMITS } from './apps.js';
import { isoTimestampSchema } from './common.js';
import { sessionRefusalDetailSchema } from './private-test-account.js';

/**
 * The managed-apps wire (MA-2): what the desktop and the managed API say to each
 * other about Composio tools, now that the project key never leaves the server.
 *
 * The desktop names a tool, a connection the SERVER issued, and arguments. It
 * never names a vendor user, entity, connected account or tool version: the
 * server derives all four from the verified sign-in, its own binding and its
 * pinned registry. Every request shape is strict, so a field this file does not
 * list is a refusal, not an extra.
 */

export const MANAGED_APPS_EXECUTE_MAX_BYTES = 256 * 1_024;
export const MANAGED_APPS_RESULT_MAX_BYTES = 512 * 1_024;

export const MANAGED_APPS_CONNECT_CALLBACK_URL = 'worksmith://composio-callback'; // = desktop COMPOSIO_CALLBACK_URL
export const MANAGED_APPS_FILE_MAX_BYTES = 20 * 1_024 * 1_024;
export const MANAGED_APPS_CONNECTIONS_MAX = 12;
export const MANAGED_APPS_TRIGGERS_MAX = 50;
export const MANAGED_APPS_EVENTS_LEASE_MAX = 25;
const serverId = (prefix: 'mac' | 'maa' | 'mai' | 'mat' | 'maf' | 'mad' | 'mae') =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{32}$`, 'u'));

/** The apps.ts slug rules (that schema is module-private there). */
const slug = z
  .string()
  .min(1)
  .max(APP_LIMITS.slugCharacters)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);

export const managedAppToolkitSchema = z
  .object({
    toolkit: slug,
    name: z.string().max(200),
    description: z.string().max(1_000),
    logoUrl: z.string().max(2_048).nullable(),
  })
  .strict();
export type ManagedAppToolkit = z.infer<typeof managedAppToolkitSchema>;

export const managedAppToolSchema = z
  .object({
    toolkit: slug,
    slug,
    /** The pinned, dated vendor version; never `latest`. */
    version: z.string().regex(/^\d{8}_\d{2}$/u),
    name: z.string().max(200),
    description: z.string().max(1_000),
    /** The admitted projection: only the arguments a tester may set. */
    inputSchema: z.record(z.unknown()),
    available: z.boolean(),
    unavailableReason: z.enum(['needs_file_staging']).optional(),
  })
  .strict();
export type ManagedAppTool = z.infer<typeof managedAppToolSchema>;

export const managedAppsListResponseSchema = z
  .object({
    ok: z.literal(true),
    /** Changes whenever the admitted set does; carries no tester data. */
    registry: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    toolkits: z.array(managedAppToolkitSchema).max(APP_LIMITS.toolkits),
    tools: z.array(managedAppToolSchema).max(APP_LIMITS.tools),
  })
  .strict();
export type ManagedAppsListResponse = z.infer<typeof managedAppsListResponseSchema>;

/**
 * The tool arguments, as sent. Not `z.record`, which silently drops an own
 * `__proto__` key: a top-level `__proto__` is refused here, like any key the
 * tool's schema doesn't declare (PC13, CL-1381).
 */
const toolArgumentsSchema = z.custom<Record<string, unknown>>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !Object.hasOwn(value, '__proto__'),
  { message: 'Arguments are a plain object with no "__proto__" key' }
);

export const managedAppsExecuteRequestSchema = z
  .object({
    /** Idempotency key, scoped to the signed-in tester. */
    callId: z.string().uuid(),
    slug,
    /** A binding id the server issued (`mac_` + 32 hex), never a vendor `ca_` id. */
    connectionId: z.string().regex(/^mac_[0-9a-f]{32}$/u),
    arguments: toolArgumentsSchema,
  })
  .strict();
export type ManagedAppsExecuteRequest = z.infer<typeof managedAppsExecuteRequestSchema>;

// connections
export const managedAppConnectionSchema = z
  .object({
    connectionId: serverId('mac'),
    toolkit: slug,
    createdAt: isoTimestampSchema,
  })
  .strict();
export const managedAppsConnectionsResponseSchema = z
  .object({
    ok: z.literal(true),
    connectable: z.array(slug).max(APP_LIMITS.toolkits), // starter toolkits with a verified approved config
    connections: z.array(managedAppConnectionSchema).max(MANAGED_APPS_CONNECTIONS_MAX), // active bindings only
  })
  .strict();
export const managedAppsConnectStartRequestSchema = z.object({ toolkit: slug }).strict();
export const managedAppsConnectStartResponseSchema = z
  .object({
    ok: z.literal(true),
    attemptId: serverId('maa'),
    authorizationUrl: z.string().url().max(2_048),
    expiresAt: isoTimestampSchema,
  })
  .strict();
export const managedAppsConnectCompleteRequestSchema = z
  .object({ attemptId: serverId('maa') })
  .strict();
export const managedAppsConnectCompleteResponseSchema = z
  .object({
    ok: z.literal(true),
    connection: managedAppConnectionSchema,
  })
  .strict();
export const managedAppsConnectionRequestSchema = z
  .object({ connectionId: serverId('mac') })
  .strict(); // status, disconnect
export const managedAppsConnectionStatusResponseSchema = z
  .object({
    ok: z.literal(true),
    connectionId: serverId('mac'),
    status: z.enum(['active', 'pending', 'needs_reconnect', 'disabled']),
  })
  .strict();
export const managedAppsDisconnectResponseSchema = z
  .object({
    ok: z.literal(true),
    remoteDeleted: z.boolean(),
  })
  .strict();

// installations and triggers
export const managedAppsInstallationRequestSchema = z.object({}).strict();
export const managedAppsInstallationResponseSchema = z
  .object({
    ok: z.literal(true),
    installationId: serverId('mai'),
  })
  .strict();
export const managedAppTriggerTypeSchema = z
  .object({
    toolkit: slug,
    slug,
    version: z.string().regex(/^\d{8}_\d{2}$/u),
    name: z.string().max(200),
    description: z.string().max(1_000),
    configSchema: z.record(z.unknown()), // FORMAT v2 projection of the config schema
  })
  .strict();
export const managedAppsTriggerTypesResponseSchema = z
  .object({
    ok: z.literal(true),
    registry: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    triggerTypes: z.array(managedAppTriggerTypeSchema).max(200),
  })
  .strict();
export const managedAppTriggerSchema = z
  .object({
    triggerId: serverId('mat'),
    installationId: serverId('mai'),
    connectionId: serverId('mac'),
    slug,
    state: z.enum(['enabled', 'disabled', 'unknown']),
    createdAt: isoTimestampSchema,
  })
  .strict();
export const managedAppsTriggerCreateRequestSchema = z
  .object({
    callId: z.string().uuid(),
    installationId: serverId('mai'),
    connectionId: serverId('mac'),
    slug,
    config: z.record(z.unknown()),
  })
  .strict();
export const managedAppsTriggerResponseSchema = z
  .object({
    ok: z.literal(true),
    trigger: managedAppTriggerSchema,
  })
  .strict();
export const managedAppsTriggerSetEnabledRequestSchema = z
  .object({
    triggerId: serverId('mat'),
    enabled: z.boolean(),
  })
  .strict();
export const managedAppsTriggerSetEnabledResponseSchema = z
  .object({
    ok: z.literal(true),
    trigger: managedAppTriggerSchema,
    remoteApplied: z.boolean(),
  })
  .strict();
export const managedAppsTriggerDeleteRequestSchema = z
  .object({ triggerId: serverId('mat') })
  .strict();
export const managedAppsTriggerDeleteResponseSchema = z
  .object({
    ok: z.literal(true),
    remoteDeleted: z.boolean(),
  })
  .strict();
export const managedAppsTriggersResponseSchema = z
  .object({
    ok: z.literal(true),
    triggers: z.array(managedAppTriggerSchema).max(MANAGED_APPS_TRIGGERS_MAX),
  })
  .strict();

// events
export const managedAppsEventsLeaseRequestSchema = z
  .object({
    installationId: serverId('mai'),
    max: z.number().int().min(1).max(MANAGED_APPS_EVENTS_LEASE_MAX),
  })
  .strict();
export const managedAppEventSchema = z
  .object({
    sequence: z.number().int().min(1), // per (tester, installation); no cross-tester gaps
    eventId: serverId('mae'),
    triggerId: serverId('mat'),
    slug,
    occurredAt: isoTimestampSchema,
    payload: z.record(z.unknown()),
    withheldFiles: z.number().int().min(0).max(5),
  })
  .strict();
export const managedAppsEventsLeaseResponseSchema = z
  .object({
    ok: z.literal(true),
    events: z.array(managedAppEventSchema).max(MANAGED_APPS_EVENTS_LEASE_MAX),
    leaseMs: z.number().int().min(1),
  })
  .strict();
export const managedAppsEventsAckRequestSchema = z
  .object({
    installationId: serverId('mai'),
    through: z.number().int().min(1),
  })
  .strict();
export const managedAppsEventsAckResponseSchema = z
  .object({
    ok: z.literal(true),
    ackedThrough: z.number().int().min(0),
  })
  .strict();

// files
export const managedAppsFileStageRequestSchema = z
  .object({
    slug,
    name: z
      .string()
      .min(1)
      .max(255)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the purpose.
      .regex(/^[^/\\\u0000-\u001f\u007f]+$/u),
    mimetype: z
      .string()
      .max(255)
      .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u),
    size: z.number().int().min(1).max(MANAGED_APPS_FILE_MAX_BYTES),
  })
  .strict();
export const managedAppsFileStageResponseSchema = z
  .object({
    ok: z.literal(true),
    receipt: serverId('maf'),
    expiresAt: isoTimestampSchema,
  })
  .strict();
export const managedAppsFileBytesResponseSchema = z
  .object({
    ok: z.literal(true),
    receipt: serverId('maf'),
    staged: z.literal(true),
  })
  .strict();
export const managedAppReturnedFileSchema = z
  .object({
    receipt: serverId('mad'),
    path: z.string().max(512), // FORMAT instance path of the output
    name: z.string().max(255),
    mimetype: z.string().max(255),
    expiresAt: isoTimestampSchema,
  })
  .strict();
export const managedAppsFileDownloadRequestSchema = z.object({ receipt: serverId('mad') }).strict();

export const managedAppsExecuteResponseSchema = z
  .object({
    ok: z.literal(true),
    /** The vendor's `data`, sanitised; never the vendor envelope. */
    result: z.unknown(),
    withheldFiles: z.number().int().min(0).max(5),
    files: z.array(managedAppReturnedFileSchema).max(5).optional(),
  })
  .strict();
export type ManagedAppsExecuteResponse = z.infer<typeof managedAppsExecuteResponseSchema>;

/**
 * One closed vocabulary for every refusal, like the managed attempt wire's. No
 * `PublicErrorCode` is involved: the desktop maps these onto its own capability
 * refusals.
 */
export const managedAppsErrorSchema = z
  .object({
    ok: z.literal(false),
    error: z.enum([
      'validation_error',
      'argument_refused',
      'reauthentication_required',
      'tester_not_allowed',
      'apps_unavailable',
      'tool_unavailable',
      'connection_unavailable',
      'call_conflict',
      'call_in_progress',
      'call_outcome_unknown',
      'call_already_ran',
      'app_refused',
      'result_too_large',
      'test_limit_exceeded',
      'connect_unavailable',
      'connect_pending',
      'connect_failed',
      'installation_unavailable',
      'trigger_unavailable',
      'trigger_exists',
      'receipt_unavailable',
      'file_too_large',
    ]),
    dispatch: z.enum(['not_dispatched', 'failed', 'unknown', 'completed']),
    /** A classification path (format §4) for an argument refusal; never a value. */
    path: z.string().max(512).optional(),
    detail: sessionRefusalDetailSchema.optional(),
  })
  .strict();
export type ManagedAppsErrorBody = z.infer<typeof managedAppsErrorSchema>;
