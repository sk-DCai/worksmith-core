import { z } from 'zod';
import { capabilityGrantsSchema } from '../entities/agent-key.js';
import { idSchema } from '../entities/common.js';
import { VENDOR_ACCOUNT_ID_CHARACTERS } from '../entities/connection.js';
import { permissionActionSchema, permissionMatchedLayerSchema } from '../entities/ruleset.js';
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
 * WHAT IT ANSWERS WITH NOW. One row per (scope × permission-key family): the
 * effect the gate would enforce, and WHICH source decided it. The rows are
 * produced by `projectEffectiveAccess` in `@worksmith/agent-core`, which calls
 * the very evaluator the gate calls — the projection cannot disagree with the
 * gate because it IS the gate's verdict, recorded rather than re-derived. The
 * shapes live here (not in agent-core) only because the channel has to validate
 * them and protocol is a DAG leaf.
 */

/**
 * What kind of thing a row's scope addresses. `workspace` is the unscoped
 * baseline — the answer for a target no scoped rule names; the others each carry
 * the concrete target their scope is probed at.
 */
export const effectiveAccessScopeKindSchema = z.enum([
  'workspace',
  'folder',
  'connection',
  'capability',
]);
export type EffectiveAccessScopeKind = z.infer<typeof effectiveAccessScopeKindSchema>;

/**
 * The vocabulary §4.4 asks the read model to answer in: which SOURCE decided
 * this row. It is a lossless label over the evaluator's own `matchedLayer`
 * (carried verbatim beside it) — `defaults` is a built-in `rule`, `posture` and
 * `card` are user `policy`, `session` is a standing `grant`, and the two
 * sentinels keep their names. Both fields ship because a surface wants the word
 * and an audit wants the layer.
 */
export const effectiveAccessSourceKindSchema = z.enum([
  'hardline',
  'rule',
  'policy',
  'grant',
  'default',
]);
export type EffectiveAccessSourceKind = z.infer<typeof effectiveAccessSourceKindSchema>;

/** The scope a row was evaluated in, carrying the exact target it was probed at. */
export const effectiveAccessScopeSchema = z
  .object({
    kind: effectiveAccessScopeKindSchema,
    /** Stable identity within the kind (grant id, connection id, tool slug). */
    id: idSchema,
    /** What a person calls it (the granted path, the app, the capability). */
    label: z.string().min(1),
    /**
     * A FOLDER scope's granted path as a person may see it, when that differs:
     * from the home folder down (`~/Design`). Absent when the path names no
     * one's home, and for every other kind. Painted in place of `label`
     * (FOOTPRINT-HOVER-4).
     */
    pathDisplay: z.string().min(1).optional(),
    /**
     * The folder's NAME beside `pathDisplay`: the last segment of the real path,
     * or `~` exactly when it IS a home folder (FOOTPRINT-HOVER-2 v1.2).
     */
    labelDisplay: z.string().min(1).optional(),
    /**
     * The literal target the evaluator was asked about. Stated rather than
     * implied: a read model that reported an effect without naming what it is an
     * effect ON would be unverifiable, and this is the field that lets any
     * reader replay the same question through the gate and get the same answer.
     */
    target: z.string().min(1),
  })
  .strict();
export type EffectiveAccessScope = z.infer<typeof effectiveAccessScopeSchema>;

/** One (scope × family) answer, with the source that decided it. */
export const effectiveAccessEntrySchema = z
  .object({
    /** The permission-key family, e.g. `fs.write` — the key as the gate sees it. */
    family: z.string().min(1),
    scope: effectiveAccessScopeSchema,
    effect: permissionActionSchema,
    source: z
      .object({
        kind: effectiveAccessSourceKindSchema,
        /** The evaluator's `matchedLayer`, verbatim. */
        layer: permissionMatchedLayerSchema,
        /**
         * The evaluator's `matchedRuleId`, verbatim. Positional today
         * (`<layer>#<index>`); durable once W0b's rule-id item lands. This
         * projection passes it through either way and never mints its own.
         */
        ruleId: z.string().min(1),
      })
      .strict(),
    /**
     * What the SPECIFICITY evaluator would answer for this same row, present
     * only while dual-eval shadow mode is on and only where the two differ
     * (plan §7 W5).
     *
     * It is on the ONE projection rather than in a second read model on purpose.
     * §4.4's whole rule is that the card, the Apps rail and Settings read one
     * derivation of "what can this agent do"; a shadow verdict rendered from a
     * parallel source would be the same duplication this channel exists to
     * prevent, one wave later and on the same surface. Absent means the two
     * evaluators agree — which is the answer for almost every row — so a surface
     * that ignores this field shows exactly what it showed before.
     */
    shadow: z
      .object({
        effect: permissionActionSchema,
        layer: permissionMatchedLayerSchema,
        ruleId: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type EffectiveAccessEntry = z.infer<typeof effectiveAccessEntrySchema>;

/**
 * How many rows one projection may carry.
 *
 * A read model over a 2 000-tool catalog would not fit the 512KB response cap,
 * and a response that fails to serialize is a permissions surface that shows
 * nothing at all. The bound is stated here, the overflow is REPORTED
 * (`omittedScopes`) rather than silently dropped, and the caller orders scopes
 * strictest-first so what falls off the end is the permissive tail.
 */
export const EFFECTIVE_ACCESS_MAX_ENTRIES = 512;

export const effectiveAccessProjectionSchema = z
  .object({
    agentId: idSchema,
    entries: z.array(effectiveAccessEntrySchema).max(EFFECTIVE_ACCESS_MAX_ENTRIES),
    /**
     * Scopes the caller offered that did not fit {@link EFFECTIVE_ACCESS_MAX_ENTRIES}.
     * Non-zero means "this list is not everything" — a surface must say so
     * rather than reading absence as permission.
     */
    omittedScopes: z.number().int().nonnegative(),
  })
  .strict();
export type EffectiveAccessProjection = z.infer<typeof effectiveAccessProjectionSchema>;

export const effectiveAccessChannel = defineChannel({
  request: withSerializedByteCap(
    z.object({ agentId: runtimeIdSchema }).strict(),
    RUNTIME_LIMITS.requestBytes,
    'Effective-access projection request'
  ),
  // `publicResponseSchema` already caps the serialized envelope at
  // `RUNTIME_LIMITS.responseBytes`; `EFFECTIVE_ACCESS_MAX_ENTRIES` is what keeps
  // a large catalog from reaching that cap in the first place.
  response: publicResponseSchema(effectiveAccessProjectionSchema),
});

/**
 * One Regime-A "Apps" capability row (W3 §D `permissions.getEffectiveAccess`):
 * the effective grants for one connection the agent can reach, plus a
 * plain-language label the card renders instead of a connection id.
 *
 * It lives beside the W0b projection above rather than in the channel map,
 * because the two are the same question asked by two surfaces — and the map has
 * a size the grandfather list bought it and nothing more.
 *
 * L6 F8 added the two account fields, because a workspace may now hold TWO
 * accounts of one toolkit and a row that named neither which account it is nor
 * whether this agent picked it could not be told apart from its sibling. Both
 * are OPTIONAL so every response shape written before selection still parses —
 * absent reads exactly as F8's first half read it: identity unknown, nobody has
 * chosen. The store always sends both.
 */
export const capabilityRowSchema = z
  .object({
    connectionId: runtimeIdSchema,
    /** `connections.account_label` — toolkit-derived, never vendor data. */
    label: z.string().min(1).max(256),
    vendorAccountId: z.string().max(VENDOR_ACCOUNT_ID_CHARACTERS).optional(),
    capabilities: capabilityGrantsSchema,
    readOnlyMode: z.boolean(),
    preferred: z.boolean().optional(),
  })
  .strict();
