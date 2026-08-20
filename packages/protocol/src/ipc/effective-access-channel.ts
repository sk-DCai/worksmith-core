import { z } from 'zod';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';

/**
 * The ONE effective-access read model (implementation plan §4.4, §7 W0b).
 *
 * WHY IT EXISTS SEPARATELY FROM `permissions.getEffectiveAccess`. What a run may
 * actually reach is derivable today from three protocol namespaces — `permissions`
 * (folder grants + posture), `apps.*ToolMatrix` (per-connection capabilities) and
 * `approvals` (standing grants). Three derivations of one answer on a security
 * surface is a bug waiting to be shipped, not a cosmetic duplication, and the
 * plan's rule is that the single projection lands BEFORE any wave redraws a
 * permissions surface. `getEffectiveAccess` stays exactly as W3 shipped it (the
 * Regime-A Apps card reads it); this channel is the projection everything drawn
 * after W0b reads instead.
 *
 * WHAT IT ANSWERS WITH TODAY. Nothing. The projection is built in agent-core by
 * the effective-access work item of this same wave; this module declares the
 * contract so the channel exists once, with one name, rather than being invented
 * twice. The response value is an EMPTY strict object and main answers `{}`
 * — an honest "no projection yet" rather than a plausible-looking shape nobody
 * computed. Widening this schema is the projection's landing.
 *
 * TODO(W0b:effective-access): replace {@link effectiveAccessProjectionSchema}
 * with the agent-core projection (apps capability rows + machine grants +
 * posture + standing grants, each with the rule id that produced it) and route
 * the main handler at it.
 */
export const effectiveAccessProjectionSchema = z.object({}).strict();
export type EffectiveAccessProjection = z.infer<typeof effectiveAccessProjectionSchema>;

export const effectiveAccessChannel = defineChannel({
  request: withSerializedByteCap(
    z.object({ agentId: runtimeIdSchema }).strict(),
    RUNTIME_LIMITS.requestBytes,
    'Effective-access projection request'
  ),
  response: publicResponseSchema(effectiveAccessProjectionSchema),
});
