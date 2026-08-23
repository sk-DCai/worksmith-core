import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { idSchema, isoTimestampSchema } from './common.js';
import { modelCapabilitySchema } from './inference-source.js';

/**
 * `agent_model_pins(agent_id, capability, source_id, model_id, effort)` — the
 * per-capability pin the design's three-row Models picker writes (plan §3.2-4,
 * §7 W4 Contracts; design §1.3 Settings → Models).
 *
 * WHY A TABLE RATHER THAN MORE COLUMNS ON `agents`. The agent row carries
 * exactly one denormalised model triple today (`defaultModelId`,
 * `defaultEffort`, and the W2 provider column), which can express the reasoning
 * row and nothing else. A second capability is a second row here, not a second
 * column there — and the legacy triple is RETAINED BY CHOICE as the
 * denormalised reasoning row so W4's dual-write keeps every existing reader
 * working (the embedded SQLite is 3.53.2 and supports `ALTER TABLE … DROP
 * COLUMN`, so keeping them is policy, not a limitation — plan §3.2-4).
 *
 * INHERITANCE IS ABSENCE. There is no `inherit` value: an agent with no row for
 * a capability inherits `workspace_settings.default_pins`. Modelling inheritance
 * as a stored sentinel would give two ways to spell the same state, and the
 * picker's `Inherit — <workspace default>` option would then have to guess which
 * one it is looking at.
 */

/** The pin itself, without the agent that owns it. */
export const modelPinSchema = z
  .object({
    sourceId: idSchema,
    modelId: idSchema,
    /**
     * NULL means "the model's own default effort". The renderer's 5-level
     * vocabulary is the protocol's (`runtime/effort-capability.ts`); a model
     * whose family exposes no reasoning control simply carries null.
     */
    effort: effortIdSchema.nullable(),
  })
  .strict();
export type ModelPin = z.infer<typeof modelPinSchema>;

/** One durable pin row, as read. */
export const agentModelPinSchema = modelPinSchema
  .extend({
    agentId: idSchema,
    capability: modelCapabilitySchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type AgentModelPin = z.infer<typeof agentModelPinSchema>;

/**
 * Set or CLEAR one agent's pin for one capability. An explicit `null` pin is the
 * picker's `Inherit — <workspace default>` selection: it deletes the row, which
 * is what makes inheritance a single representable state rather than two.
 */
export const setAgentModelPinRequestSchema = z
  .object({
    agentId: idSchema,
    capability: modelCapabilitySchema,
    pin: modelPinSchema.nullable(),
  })
  .strict();
export type SetAgentModelPinRequest = z.infer<typeof setAgentModelPinRequestSchema>;

/**
 * Set or clear ONE workspace default. Per-capability for the same reason the
 * suspension set is per-reason: a whole-map write is how changing the `fast`
 * default silently reverts somebody's `reasoning` default.
 */
export const setWorkspaceModelDefaultRequestSchema = z
  .object({
    capability: modelCapabilitySchema,
    pin: modelPinSchema.nullable(),
  })
  .strict();
export type SetWorkspaceModelDefaultRequest = z.infer<typeof setWorkspaceModelDefaultRequestSchema>;

/** A1's concrete workspace-owned web/media/voice slots, in prototype order. */
export const WORKSPACE_TOOL_SLOTS = [
  'web',
  'image',
  'video',
  'music',
  'audio',
  'tts',
  'stt',
] as const;
export const workspaceToolSlotSchema = z.enum(WORKSPACE_TOOL_SLOTS);
export type WorkspaceToolSlot = z.infer<typeof workspaceToolSlotSchema>;

/**
 * Future source-backed tool defaults use the same durable identity as core pins.
 * Today every slot is unsupported by the inference dispatch seam, so the public
 * UI renders this map read-only and empty rather than inventing a selectable row.
 */
export const workspaceToolDefaultsSchema = z.record(workspaceToolSlotSchema, modelPinSchema);
export type WorkspaceToolDefaults = z.infer<typeof workspaceToolDefaultsSchema>;
