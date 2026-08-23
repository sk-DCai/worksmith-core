import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { providerConnectionSchema } from './provider-connection.js';

/**
 * The W4 inference-source vocabulary (implementation plan §3.2-4 as amended by
 * the second review's P0-R3 and §10.2-2, §7 W4).
 *
 * WHY THESE LIVE IN PROTOCOL RATHER THAN `packages/inference`. `packages/inference`
 * is the pure leaf that owns the *behaviour* — the eligibility predicate, the
 * cooldown transitions, the adapter table, the provider rows. It cannot own the
 * *schemas*, because the schemas cross the IPC boundary (`models:listSources`)
 * and `packages/protocol` may import nothing (the `protocol-is-pure` cruise
 * rule), so a schema defined in the leaf could never be referenced from a
 * channel. The leaf therefore depends on protocol and re-exports these, which is
 * what keeps ONE vocabulary rather than a wire copy and a runtime copy that drift.
 */

/**
 * How a source is authenticated and where it runs. This is the axis the spend
 * ledger's missing-price policy keys on (`local_process`/`local_runtime` are
 * declared zero-cost by KIND — plan §7 W0b item 6), and the axis the sources
 * drill-in groups by (Subscriptions / API keys / Local — design §1.3).
 *
 * - `api_key`            — a metered key the user pasted; billed per token.
 * - `oauth_subscription` — a seat on somebody's coding plan, billed by window.
 * - `local_process`      — a server the user runs (Ollama, LM Studio, llama.cpp).
 * - `local_runtime`      — weights executed in-process. No row ships one today;
 *                          the value exists so a later runtime is not a schema
 *                          migration, and so `local_*` reads as one zero-cost
 *                          family in the ledger's declaration.
 */
export const SOURCE_KINDS = [
  'api_key',
  'oauth_subscription',
  'local_process',
  'local_runtime',
] as const;
export const sourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof sourceKindSchema>;

/** The two `local_*` kinds, named once so the zero-cost declaration has one home. */
export const LOCAL_SOURCE_KINDS = [
  'local_process',
  'local_runtime',
] as const satisfies readonly SourceKind[];

/**
 * ELIGIBILITY IS ENFORCED, NOT LABELLED (plan §3.2-4, amended §10.2-2).
 *
 * - `unrestricted`     — any run origin, any capability.
 * - `interactive_only` — the terms permit *personal interactive use* only. Kimi
 *   Code's guidelines are the live example: third-party coding tools are
 *   allowed, but "non-interactive purposes — such as scripted batch execution —
 *   go beyond normal use". A source carrying this policy may serve the
 *   `reasoning` capability of a user-initiated run and NOTHING else — not a
 *   schedule, not an event, not an A2A delivery, not a background review fork,
 *   and never a `fast`/housekeeping dispatch even inside a user-initiated run
 *   and even when explicitly pinned.
 *
 * The predicate that enforces it is `eligibleForDispatch` in
 * `@worksmith/inference`; this module owns only the vocabulary it decides over.
 */
export const SOURCE_ELIGIBILITIES = ['unrestricted', 'interactive_only'] as const;
export const sourceEligibilitySchema = z.enum(SOURCE_ELIGIBILITIES);
export type SourceEligibility = z.infer<typeof sourceEligibilitySchema>;

/**
 * The per-agent model capabilities (design §1.3 Settings → Models; ratified A1
 * CUT the third `web` row, which is a workspace tool setting rather than a model
 * capability). Two rows, both real:
 *
 * - `reasoning` — the agent's own turns.
 * - `fast`      — housekeeping: room floor-passing, monitor diffs, background
 *   review. Defaults METERED so housekeeping never spends a subscription window
 *   (plan §3.2-4; build-decisions §3 Consequence).
 */
export const MODEL_CAPABILITIES = ['reasoning', 'fast'] as const;
export const modelCapabilitySchema = z.enum(MODEL_CAPABILITIES);
export type ModelCapability = z.infer<typeof modelCapabilitySchema>;

/**
 * WHY RUN ORIGIN IS ITS OWN VOCABULARY AND NOT `howStarted` (plan §10.2-2).
 *
 * `howStarted` is exactly `user | schedule | event` (entities/task.ts) — it sees
 * A2A only by accident (the delivery service stamps `'event'`) and it cannot see
 * a background review fork or a housekeeping call *inside* an interactive run at
 * all. The dispatch seam therefore decides over this wider vocabulary, whose
 * members are the run's PURPOSE rather than the button that started it.
 *
 * Producers today: `user | schedule | event` (from `howStarted`) and `a2a` (the
 * delivery service, once phase 2 stops flattening it to `'event'`).
 * `review_fork` lands with W8 and inherits this rule as a W8 acceptance item.
 * Declaring it now is deliberate and costs nothing: the predicate admits an
 * `interactive_only` source for `user` alone, so every origin added later — this
 * one included — is refused by construction rather than admitted by omission.
 */
export const RUN_ORIGINS = ['user', 'schedule', 'event', 'a2a', 'review_fork'] as const;
export const runOriginSchema = z.enum(RUN_ORIGINS);
export type RunOrigin = z.infer<typeof runOriginSchema>;

export const INFERENCE_SOURCE_LIMITS = {
  /** A provider names a handful of windows, never a hundred. */
  quotaWindows: 16,
  quotaBalances: 16,
  /** Provider prose, not a document: window labels are chips in a card. */
  quotaLabelCharacters: 64,
  /** `requests` / `tokens` / `credits` — the provider's own word for the unit. */
  quotaUnitCharacters: 32,
  /** A fallback chain longer than this is a routing table, not a policy. */
  fallbackTargets: 8,
  /** Enough to read on a disabled row; not enough to hold a document. */
  reasonCharacters: 512,
} as const;

/**
 * The quota schema version. Bumping it is the whole point of the field: a
 * provider whose usage endpoint changes shape gets a NEW version and its own
 * parse arm, and a stored blob from an older app build stays readable (or is
 * refused loudly) instead of being silently mis-rendered as the current shape.
 */
export const QUOTA_SCHEMA_VERSION = 1;

/** Renderer suppression horizon for a previously validated usage observation. */
export const SOURCE_QUOTA_STALE_AFTER_MS = 15 * 60 * 1_000;

/**
 * Which slot of the DEFAULT quota card a window fills (plan §3.2-4: "the
 * Session/Weekly pair with banked resets remains the *rendering default* the
 * quota card knows how to draw"). It is a rendering hint and nothing more —
 * `id`/`label` stay the provider's own naming, so a provider with five windows
 * (GLM documents a five-hour and a weekly limit; Kimi adds credits and Extra
 * Usage) is representable without pretending to be Codex.
 */
export const QUOTA_WINDOW_ROLES = ['session', 'weekly', 'other'] as const;
export const quotaWindowRoleSchema = z.enum(QUOTA_WINDOW_ROLES);
export type QuotaWindowRole = z.infer<typeof quotaWindowRoleSchema>;

const quotaLabelSchema = z.string().min(1).max(INFERENCE_SOURCE_LIMITS.quotaLabelCharacters);
const quotaUnitSchema = z.string().min(1).max(INFERENCE_SOURCE_LIMITS.quotaUnitCharacters);

/**
 * One provider-named usage window.
 *
 * EVERY measure is OPTIONAL because providers report different halves of the
 * same idea: some give a percentage, some give used/limit counts, some give only
 * a reset instant. A window that reports nothing but its own existence is still
 * worth carrying — it is what the card renders as "resets in 3h" with no bar —
 * but the collection as a whole refuses to be empty (see `sourceQuotaSchema`),
 * because an empty quota is `null`, never a card full of blanks.
 *
 * `bankedResetsAt` is Hermes' verified banked-reset semantics: a reset the
 * provider has already granted, applied at `resetsAt`.
 */
export const quotaWindowSchema = z
  .object({
    /** Stable within the provider — the key a re-probe reconciles against. */
    id: idSchema.max(INFERENCE_SOURCE_LIMITS.quotaLabelCharacters),
    label: quotaLabelSchema,
    role: quotaWindowRoleSchema.default('other'),
    usedPct: z.number().finite().min(0).max(100).optional(),
    usedUnits: nonnegativeSafeIntegerSchema.optional(),
    limitUnits: nonnegativeSafeIntegerSchema.optional(),
    unit: quotaUnitSchema.optional(),
    resetsAt: isoTimestampSchema.optional(),
    bankedResetsAt: isoTimestampSchema.optional(),
  })
  .strict()
  .superRefine((window, context) => {
    if (
      window.usedUnits !== undefined &&
      window.limitUnits !== undefined &&
      window.usedUnits > window.limitUnits
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['usedUnits'],
        message: 'A window cannot report more use than its own limit',
      });
    }
  });
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;

/**
 * A balance rather than a window: credits that deplete and are topped up, with
 * no rolling reset. Kimi's credits and Extra Usage are the shape this exists
 * for — modelling them as windows would invent a reset the provider never
 * promised.
 */
export const quotaBalanceSchema = z
  .object({
    id: idSchema.max(INFERENCE_SOURCE_LIMITS.quotaLabelCharacters),
    label: quotaLabelSchema,
    remainingUnits: nonnegativeSafeIntegerSchema.optional(),
    grantedUnits: nonnegativeSafeIntegerSchema.optional(),
    unit: quotaUnitSchema.optional(),
    expiresAt: isoTimestampSchema.optional(),
  })
  .strict();
export type QuotaBalance = z.infer<typeof quotaBalanceSchema>;

/**
 * A source's quota, as a VERSIONED COLLECTION of provider-named windows and
 * balances (plan §3.2-4, amended second review P0-R3).
 *
 * The two-fixed-fields model was one provider's schema mistaken for a universal
 * one. Here, Codex's Session + Weekly + banked reset is ONE INSTANCE of this
 * collection (see `CODEX_SHAPED_QUOTA_EXAMPLE` in `@worksmith/inference`), not
 * the schema — and a provider with five windows, or with credits and no windows
 * at all, needs no migration.
 *
 * `observedAt` is when the probe ran, because every consumer needs to know how
 * stale the number is before it draws a bar.
 *
 * THE COLLECTION MAY NOT BE EMPTY. "When no adopted source reports quota, the
 * card does not render — it never shows synthetic windows" (plan §7 W4). An
 * empty collection is the synthetic-window bug in embryo, so the honest value
 * for "nothing reported" is `null` on the row, and the schema makes the empty
 * object unrepresentable.
 */
export const sourceQuotaSchema = z
  .object({
    schemaVersion: z.literal(QUOTA_SCHEMA_VERSION),
    observedAt: isoTimestampSchema,
    windows: z.array(quotaWindowSchema).max(INFERENCE_SOURCE_LIMITS.quotaWindows),
    balances: z.array(quotaBalanceSchema).max(INFERENCE_SOURCE_LIMITS.quotaBalances).optional(),
  })
  .strict()
  .superRefine((quota, context) => {
    if (quota.windows.length + (quota.balances?.length ?? 0) === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['windows'],
        message: 'A quota that reports nothing is null, never an empty collection',
      });
    }
    const windowIds = new Set(quota.windows.map((window) => window.id));
    if (windowIds.size !== quota.windows.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['windows'],
        message: 'Window ids must be unique within a source',
      });
    }
    const balanceIds = new Set((quota.balances ?? []).map((balance) => balance.id));
    if (balanceIds.size !== (quota.balances?.length ?? 0)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['balances'],
        message: 'Balance ids must be unique within a source',
      });
    }
  });
export type SourceQuota = z.infer<typeof sourceQuotaSchema>;

/**
 * One rung of a fallback chain. `modelId` is optional: falling back to a source
 * without naming a model means "the same capability's default there", which is
 * what a user picking a second subscription actually means.
 */
export const fallbackTargetSchema = z
  .object({
    sourceId: idSchema,
    modelId: idSchema.optional(),
  })
  .strict();
export type FallbackTarget = z.infer<typeof fallbackTargetSchema>;

/**
 * The PER-CAPABILITY fallback policy declared on the source row (plan §3.2-4,
 * inference-sources §A.5). An absent capability key means "never fall back for
 * this capability" — the fail-closed default, and the reason the map is partial
 * rather than defaulted.
 *
 * LEGALITY IS NOT DECLARED HERE. Whether a *particular* failure may be retried
 * elsewhere is W0b's certainty question, gated by `fallbackIsLegal` in
 * `@worksmith/inference`; this row says only where a legal fallback would go.
 */
export const capabilityFallbackSchema = z
  .object({
    to: z.array(fallbackTargetSchema).min(1).max(INFERENCE_SOURCE_LIMITS.fallbackTargets),
  })
  .strict();
export type CapabilityFallback = z.infer<typeof capabilityFallbackSchema>;

export const sourceFallbackPolicySchema = z.record(modelCapabilitySchema, capabilityFallbackSchema);
export type SourceFallbackPolicy = z.infer<typeof sourceFallbackPolicySchema>;

/**
 * A source row as the picker reads it: the handle-only provider connection
 * (which already carries id / providerId / accountLabel / status / keyReference
 * / baseUrl) GROWN by the four W4 attributes.
 *
 * `kind` and `eligibility` are NULLABLE because the migration is additive over
 * rows written before W4 existed; a null reads as "not yet classified", and
 * every consumer must treat that as the fail-closed value rather than a default
 * (`@worksmith/inference` exports `classifyStoredSource` so that reading happens
 * in one place).
 *
 * `frozen` is DERIVED (`cooldownUntil` is in the future) and carried anyway, for
 * the same reason `WorkspaceSuspensions.suspended` is: every consumer asks that
 * question first, and deriving it in each of them is how two surfaces end up
 * disagreeing about whether a source can dispatch.
 */
export const inferenceSourceSchema = providerConnectionSchema
  .extend({
    kind: sourceKindSchema.nullable(),
    eligibility: sourceEligibilitySchema.nullable(),
    quota: sourceQuotaSchema.nullable(),
    cooldownUntil: isoTimestampSchema.nullable(),
    frozen: z.boolean(),
    fallback: sourceFallbackPolicySchema.nullable(),
  })
  .strict();
export type InferenceSource = z.infer<typeof inferenceSourceSchema>;
