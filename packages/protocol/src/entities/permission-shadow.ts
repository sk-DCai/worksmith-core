// The vocabulary of DUAL-EVAL SHADOW MODE (plan §7 W5).
//
// W5 adds a second permission evaluator — specificity-wins within layer — and
// ships it switched OFF in the only sense that matters: last match still decides
// every call in the product. The specificity evaluator runs beside it on the
// same call, over the same ruleset, and its answer is recorded rather than
// enforced. This file is the closed vocabulary those recordings are written in.
//
// WHY A SOAK AND NOT A FLAG DAY. The evaluator is the moat. A rewrite of the
// rule that decides "may this agent do this?" cannot be reviewed into
// correctness, because the interesting cases are the rulesets real people build
// over months, not the ones a test author imagines. So the change is measured
// against production traffic first, in two directions, and the direction that
// can HARM is held to a stricter bar than the one that cannot:
//
//   `tightened`  — production allowed, specificity would ask or deny. Under the
//                  flip a user would be asked about something that used to pass.
//                  Annoying; never dangerous.
//   `widened`    — production asked or denied, specificity would ALLOW. This is
//                  the allow-regression: under the flip, something that used to
//                  stop for the user would stop for nobody. The exit bar is
//                  ZERO of these left unexplained.
//
// WHAT "EXPLAINED" MEANS is defined by {@link permissionShadowExplained} rather
// than by a person's judgement of a row, so the readiness number cannot be
// talked up. Two classes are explained by construction because they can only
// ever tighten; everything else stays unexplained until a review writes a
// disposition onto the row.

import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';
import {
  permissionShadowReadiness as computeReadiness,
  PERMISSION_SHADOW_BLOCKERS,
  PERMISSION_SHADOW_CLASSES,
  PERMISSION_SHADOW_DIRECTIONS,
  PERMISSION_SHADOW_DISPOSITIONS,
  type PermissionShadowReadiness,
  type PermissionShadowReport,
} from './permission-shadow-soak.js';
import { permissionActionSchema, permissionMatchedLayerSchema } from './ruleset.js';

// The POLICY — thresholds, the corpus contract, the fold, the readiness read and
// its formatting — lives in `permission-shadow-soak.ts`, which imports nothing so
// `scripts/shadow-report.mjs` can execute it under plain Node. Re-exported here
// so every consumer keeps one import site, and so the schemas below are built
// FROM the same literal tuples the policy is written against rather than beside
// them.
export * from './permission-shadow-soak.js';

/**
 * Which evaluator the gate enforces.
 *
 * `shadow` is the shipped default: last match decides, specificity is recorded.
 * `last-match` is the KILL SWITCH — it does not merely ignore the shadow
 * verdict, it stops computing one, so a suspected fault in the new evaluator
 * costs nothing at all on the hot path. Restoring it is a flag, never a
 * migration: no durable row's meaning depends on which mode wrote it, and the
 * recorded decisions are an append-only observation log that the gate never
 * reads back.
 * `specificity` is the flip, and W5 does not turn it on anywhere.
 */
export const permissionEvaluatorModeSchema = z.enum(['last-match', 'shadow', 'specificity']);
export type PermissionEvaluatorMode = z.infer<typeof permissionEvaluatorModeSchema>;

/** The mode the product ships in until the soak's exit bar is met. */
export const DEFAULT_PERMISSION_EVALUATOR_MODE: PermissionEvaluatorMode = 'shadow';

/** Which way a disagreement points. See the header. */
export const permissionShadowDirectionSchema = z.enum(PERMISSION_SHADOW_DIRECTIONS);

/**
 * WHY the two evaluators differed, computed from the two verdicts and the two
 * rules that produced them — never from prose.
 *
 *   `specificity_narrowed` — same layer, the shadow matched a strictly more
 *       specific rule, and the effect got stricter. The feature working as
 *       designed; explained by construction.
 *   `tie_break_safer` — same layer, the two rules are equally specific, and the
 *       shadow took the safer action. The product's own Auto-review copy already
 *       promises this ("ties go to the safer answer"); explained by construction
 *       because it can only ever tighten.
 *   `specificity_widened` — same layer, the shadow matched a strictly more
 *       specific rule whose effect is MORE permissive. The narrow exception
 *       beating the broad prohibition is exactly what "except my team" asks for,
 *       so this class is legitimate — and it is also the only way a flip can
 *       open something, so every row of it is held for review.
 *   `layer_shift` — the two verdicts name different layers. Impossible by
 *       construction (both evaluators walk layers identically), so a row here is
 *       a defect in the evaluator, not a finding about a ruleset.
 *   `unclassified` — anything else, including a shadow verdict from a LESS
 *       specific rule. Also impossible by construction, and also never
 *       explained away.
 */
export const permissionShadowClassSchema = z.enum(PERMISSION_SHADOW_CLASSES);

/**
 * What a review decided about one recorded disagreement. `pending` is the state
 * every row is written in; the other three are the outcomes of a human looking
 * at it, and they exist separately because "we understand this and it is fine"
 * and "we understand this and it is a bug" must not collapse into one word.
 */
export const permissionShadowDispositionSchema = z.enum(PERMISSION_SHADOW_DISPOSITIONS);

/** Bounds on the durable observation log. */
export const PERMISSION_SHADOW_LIMITS = {
  /** One page of disagreements. */
  rows: 200,
  /** A permission key is a short identifier, never prose. */
  permissionCharacters: 128,
  /** Targets are paths and capability strings; long, but not unbounded. */
  targetCharacters: 1_024,
  ruleIdCharacters: 128,
} as const;

/** One recorded disagreement between the two evaluators. */
export const permissionShadowDecisionSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    /** The runtime run the call belonged to, when one was in scope. */
    runId: idSchema.nullable(),
    permission: z.string().min(1).max(PERMISSION_SHADOW_LIMITS.permissionCharacters),
    target: z.string().min(1).max(PERMISSION_SHADOW_LIMITS.targetCharacters),
    /** What the gate actually enforced (last match). */
    productionEffect: permissionActionSchema,
    productionLayer: permissionMatchedLayerSchema,
    productionRuleId: z.string().min(1).max(PERMISSION_SHADOW_LIMITS.ruleIdCharacters),
    /** What specificity would have enforced. Never enforced in shadow mode. */
    shadowEffect: permissionActionSchema,
    shadowLayer: permissionMatchedLayerSchema,
    shadowRuleId: z.string().min(1).max(PERMISSION_SHADOW_LIMITS.ruleIdCharacters),
    direction: permissionShadowDirectionSchema,
    class: permissionShadowClassSchema,
    disposition: permissionShadowDispositionSchema,
    /** Free-text only from a REVIEWER, never from a model or a connected app. */
    dispositionNote: z.string().max(PERMISSION_SHADOW_LIMITS.targetCharacters).nullable(),
    /** Which rule class of the golden corpus this row exercised, when known. */
    corpusClass: z.string().max(PERMISSION_SHADOW_LIMITS.ruleIdCharacters).nullable(),
    recordedAt: isoTimestampSchema,
  })
  .strict();
export type PermissionShadowDecision = z.infer<typeof permissionShadowDecisionSchema>;

/** The soak's counters, in the two directions the plan asks them to be read in. */
export const permissionShadowReportSchema = z
  .object({
    /** Every shadow evaluation performed, agreements included. */
    decisionsObserved: z.number().int().nonnegative(),
    /** Rows where the two evaluators produced different effects. */
    disagreements: z.number().int().nonnegative(),
    tightened: z.number().int().nonnegative(),
    widened: z.number().int().nonnegative(),
    /** Widened rows that no review has explained. The number that must reach 0. */
    unexplainedAllowRegressions: z.number().int().nonnegative(),
    byClass: z.record(permissionShadowClassSchema, z.number().int().nonnegative()),
    /** The oldest observation in the window, or null when nothing was recorded. */
    observationStartedAt: isoTimestampSchema.nullable(),
    /** Golden-corpus rule classes seen at least once. */
    corpusClassesExercised: z.array(z.string()).max(PERMISSION_SHADOW_LIMITS.rows),
  })
  .strict();

/** Why the flip is not legal yet, in a closed vocabulary. */
export const permissionShadowBlockerSchema = z.enum(PERMISSION_SHADOW_BLOCKERS);

export const permissionShadowReadinessSchema = z
  .object({
    ready: z.boolean(),
    observedDays: z.number().nonnegative(),
    blockers: z.array(permissionShadowBlockerSchema),
  })
  .strict();

/**
 * The readiness read, RE-EXPORTED from the policy module.
 *
 * The implementation is deliberately NOT duplicated here. The policy has to run
 * in two places — inside the app, and inside `scripts/shadow-report.mjs` under
 * plain Node — and a second copy in this file is exactly the drift D-41c argues
 * against: "explained" and the thresholds would then have two definitions, and
 * the one a person consults before the flip would not be the one the app used.
 *
 * The schemas above and the plain shapes the policy is written against are
 * pinned at RUNTIME rather than by type gymnastics: `permission-shadow.test.ts`
 * parses the fold's output through `permissionShadowReportSchema` and this
 * function's output through `permissionShadowReadinessSchema`. That is a
 * stronger check than an assignability assertion — it validates real values —
 * and it does not require contorting a readonly array into a mutable one to
 * satisfy zod's inference.
 */
export const permissionShadowReadiness: (input: {
  readonly report: PermissionShadowReport;
  readonly now: string;
  readonly corpusClasses: readonly string[];
}) => PermissionShadowReadiness = computeReadiness;
