import { z } from 'zod';
import { APP_LIMITS } from './apps.js';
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

export const managedAppsExecuteResponseSchema = z
  .object({
    ok: z.literal(true),
    /** The vendor's `data`, sanitised; never the vendor envelope. */
    result: z.unknown(),
    withheldFiles: z.number().int().min(0).max(5),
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
    ]),
    dispatch: z.enum(['not_dispatched', 'failed', 'unknown', 'completed']),
    /** A classification path (format §4) for an argument refusal; never a value. */
    path: z.string().max(512).optional(),
    detail: sessionRefusalDetailSchema.optional(),
  })
  .strict();
export type ManagedAppsErrorBody = z.infer<typeof managedAppsErrorSchema>;
