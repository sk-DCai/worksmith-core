import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/**
 * The ONE workspace singleton (implementation plan §4.3 / §7 W0a item 5).
 *
 * Five later waves each introduce a piece of workspace-wide state — the
 * admission gate's e-stop and spend ceiling (W0b), the relay endpoint (W9),
 * and the workspace-default model pins (W4). Built once here, they share a
 * single row with one version counter; built per wave, they would become five
 * independently-invented singletons with five reconciliation stories.
 *
 * This module is the SUBSTRATE only: nothing consumes these fields yet. Each
 * owning wave narrows its own field (W0b supersedes the plain `estop` boolean
 * with the `workspace_suspensions` reason set; W4 narrows the pin capability
 * key to its capability enum) without needing a second singleton.
 */

export const WORKSPACE_SETTINGS_LIMITS = {
  /** A URL, not a document. Bounded so the row can never carry a payload. */
  relayEndpointCharacters: 2_048,
  /** One default pin per capability; the bound is a sanity ceiling, not a design. */
  defaultPinCapabilities: 64,
  /** One year of hours — a rolling spend window longer than this is a typo. */
  spendWindowHours: 24 * 366,
} as const;

/**
 * The rolling-window spend ceiling (plan §7 W0a item 6). Two thresholds, one
 * window: `soft` warns, `hard` refuses. Amounts are microcents so the whole
 * ledger stays in exact integers.
 */
export const spendCeilingSchema = z
  .object({
    windowHours: z.number().int().positive().max(WORKSPACE_SETTINGS_LIMITS.spendWindowHours),
    softMicrocents: nonnegativeSafeIntegerSchema,
    hardMicrocents: nonnegativeSafeIntegerSchema,
  })
  .strict()
  .refine((ceiling) => ceiling.softMicrocents <= ceiling.hardMicrocents, {
    path: ['softMicrocents'],
    message: 'The soft warning threshold must not exceed the hard refusal threshold',
  });
export type SpendCeiling = z.infer<typeof spendCeilingSchema>;

/**
 * Where this workspace reaches the Worksmith relay (plan §7 W9). Restricted to
 * http/https because the only two callers this can ever have are a fetch and a
 * websocket upgrade; `http` stays legal for a locally hosted relay.
 */
export const relayEndpointSchema = z
  .string()
  .min(1)
  .max(WORKSPACE_SETTINGS_LIMITS.relayEndpointCharacters)
  .url()
  .refine((value) => /^https?:\/\//iu.test(value), {
    message: 'A relay endpoint is an http(s) URL',
  });

/**
 * One workspace-default model pin — the agent-less half of W4's
 * `agent_model_pins(agent_id, capability, source_id, model_id, effort)`. The
 * capability key stays a bounded id here; W4 narrows it to its own enum when it
 * lands the sources schema.
 */
export const workspaceModelPinSchema = z
  .object({
    sourceId: idSchema,
    modelId: idSchema,
    effort: idSchema.nullable(),
  })
  .strict();
export type WorkspaceModelPin = z.infer<typeof workspaceModelPinSchema>;

/** The workspace defaults every agent inherits until it pins its own. */
export const workspaceDefaultPinsSchema = z
  .record(idSchema, workspaceModelPinSchema)
  .refine((pins) => Object.keys(pins).length <= WORKSPACE_SETTINGS_LIMITS.defaultPinCapabilities, {
    message: 'Too many workspace default pins',
  });
export type WorkspaceDefaultPins = z.infer<typeof workspaceDefaultPinsSchema>;

/** The mutable fields of the singleton, without its row identity. */
export const workspaceSettingsValuesSchema = z
  .object({
    /**
     * The manual stop. W0b supersedes this with the `workspace_suspensions`
     * reason set (`estop_manual | spend_cap`); until then it is the one honest
     * switch the substrate can carry.
     */
    estop: z.boolean(),
    spendCeiling: spendCeilingSchema.nullable(),
    relayEndpoint: relayEndpointSchema.nullable(),
    defaultPins: workspaceDefaultPinsSchema.nullable(),
  })
  .strict();
export type WorkspaceSettingsValues = z.infer<typeof workspaceSettingsValuesSchema>;

/** What the singleton holds on a workspace that has never been configured. */
export const WORKSPACE_SETTINGS_DEFAULTS: WorkspaceSettingsValues = Object.freeze({
  estop: false,
  spendCeiling: null,
  relayEndpoint: null,
  defaultPins: null,
});

/**
 * The singleton as it is read. `version` is the optimistic-concurrency token:
 * every accepted patch bumps it, and a patch carrying a stale one is refused
 * rather than silently overwriting a concurrent write (the `memory_items`
 * precedent).
 */
export const workspaceSettingsSchema = workspaceSettingsValuesSchema
  .extend({
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type WorkspaceSettings = z.infer<typeof workspaceSettingsSchema>;

/**
 * A partial write. An ABSENT key leaves the field alone; an explicit `null`
 * clears it — the two are distinguishable because the schema is strict and
 * optional rather than defaulted.
 */
export const workspaceSettingsPatchSchema = workspaceSettingsValuesSchema.partial();
export type WorkspaceSettingsPatch = z.infer<typeof workspaceSettingsPatchSchema>;
