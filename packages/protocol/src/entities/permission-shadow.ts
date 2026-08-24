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
import { permissionActionSchema, permissionMatchedLayerSchema } from './ruleset.js';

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
export const permissionShadowDirectionSchema = z.enum(['tightened', 'widened']);
export type PermissionShadowDirection = z.infer<typeof permissionShadowDirectionSchema>;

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
export const permissionShadowClassSchema = z.enum([
  'specificity_narrowed',
  'tie_break_safer',
  'specificity_widened',
  'layer_shift',
  'unclassified',
]);
export type PermissionShadowClass = z.infer<typeof permissionShadowClassSchema>;

/**
 * What a review decided about one recorded disagreement. `pending` is the state
 * every row is written in; the other three are the outcomes of a human looking
 * at it, and they exist separately because "we understand this and it is fine"
 * and "we understand this and it is a bug" must not collapse into one word.
 */
export const permissionShadowDispositionSchema = z.enum([
  'pending',
  'expected',
  'defect',
  'accepted',
]);
export type PermissionShadowDisposition = z.infer<typeof permissionShadowDispositionSchema>;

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

/**
 * The quantified exit for the soak (plan §7 W5 acceptance 2, second review
 * §6.6). Both floors AND the corpus condition are stated so nothing here is a
 * matter of opinion: the flip is legal when the observation window is at least
 * this old, at least this many decisions were seen, and no allow-regression is
 * left unexplained — "whichever is later" resolved by
 * {@link permissionShadowReadiness}.
 */
export const PERMISSION_SHADOW_SOAK = {
  minimumDays: 14,
  minimumDecisions: 500,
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

/**
 * Whether a recorded row counts as EXPLAINED for the exit bar.
 *
 * Two classes are explained by construction: both can only tighten, so neither
 * can turn into an allow-regression however many of them accumulate. Everything
 * else needs a person, and `pending` is not a person.
 */
export function permissionShadowExplained(
  row: Pick<PermissionShadowDecision, 'class' | 'disposition'>
): boolean {
  if (row.class === 'specificity_narrowed' || row.class === 'tie_break_safer') return true;
  return row.disposition !== 'pending';
}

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
export type PermissionShadowReport = z.infer<typeof permissionShadowReportSchema>;

/** Why the flip is not legal yet, in a closed vocabulary. */
export const permissionShadowBlockerSchema = z.enum([
  'window_too_short',
  'too_few_decisions',
  'corpus_incomplete',
  'unexplained_allow_regressions',
]);
export type PermissionShadowBlocker = z.infer<typeof permissionShadowBlockerSchema>;

export const permissionShadowReadinessSchema = z
  .object({
    ready: z.boolean(),
    observedDays: z.number().nonnegative(),
    blockers: z.array(permissionShadowBlockerSchema),
  })
  .strict();
export type PermissionShadowReadiness = z.infer<typeof permissionShadowReadinessSchema>;

/**
 * Read the soak's exit bar off the report. Pure, so the answer is the same in a
 * test, in a script and on a screen — and so "are we ready?" can never be
 * answered by someone eyeballing the counters.
 *
 * "Whichever is later" (plan §7 W5) is implemented as a conjunction: the window
 * floors AND full corpus coverage must all hold, so satisfying one early does
 * not shorten the other.
 */
export function permissionShadowReadiness(input: {
  readonly report: PermissionShadowReport;
  readonly now: string;
  /** Every rule class the checked-in golden corpus defines. */
  readonly corpusClasses: readonly string[];
}): PermissionShadowReadiness {
  const started =
    input.report.observationStartedAt === null
      ? null
      : Date.parse(input.report.observationStartedAt);
  const now = Date.parse(input.now);
  const observedDays =
    started === null || Number.isNaN(started) || Number.isNaN(now) || now <= started
      ? 0
      : (now - started) / 86_400_000;

  const exercised = new Set(input.report.corpusClassesExercised);
  const blockers: PermissionShadowBlocker[] = [];
  if (observedDays < PERMISSION_SHADOW_SOAK.minimumDays) blockers.push('window_too_short');
  if (input.report.decisionsObserved < PERMISSION_SHADOW_SOAK.minimumDecisions) {
    blockers.push('too_few_decisions');
  }
  if (!input.corpusClasses.every((entry) => exercised.has(entry)))
    blockers.push('corpus_incomplete');
  if (input.report.unexplainedAllowRegressions > 0) {
    blockers.push('unexplained_allow_regressions');
  }
  return { ready: blockers.length === 0, observedDays, blockers };
}
