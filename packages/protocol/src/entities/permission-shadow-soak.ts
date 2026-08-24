// The SOAK POLICY for dual-eval shadow mode (plan §7 W5): the thresholds, the
// coverage contract, the fold from rows to counters, and the readiness read.
//
// WHY THIS FILE HAS NO IMPORTS, AND MUST KEEP NONE. The soak's exit bar has two
// consumers that cannot share a runtime: the app (through `@worksmith/db`'s
// store, under Electron) and `scripts/shadow-report.mjs` (plain Node, opening
// the database read-only through `node:sqlite`). A person has to be able to ask
// "is the flip allowed yet?" without launching the app or opening SQLite by
// hand — and the answer must be the SAME answer, not a second implementation
// that drifts from this one. Node executes a `.ts` module directly only when it
// is erasable and self-contained, so the zero-import rule is what makes one
// implementation reachable from both sides. Adding an import here — zod, a
// sibling entity, anything — silently breaks the script.
//
// The zod schemas that put these shapes on the wire live in
// `permission-shadow.ts`, which imports this file and re-exports it. Nothing
// here validates; validation is the schema's job and policy is this file's.

/** The three effects a permission decision can carry. */
export const PERMISSION_SHADOW_ACTIONS = ['allow', 'ask', 'deny'] as const;
export type PermissionShadowAction = (typeof PERMISSION_SHADOW_ACTIONS)[number];

/**
 * Which way a disagreement points.
 *
 * `tightened` (`allow → ask/deny`) means a user would be asked about something
 * that used to pass: annoying, never dangerous. `widened` (`ask/deny → allow`)
 * is the allow-regression — under the flip, something that used to stop for the
 * user would stop for nobody — and it is the direction the exit bar is about.
 */
export const PERMISSION_SHADOW_DIRECTIONS = ['tightened', 'widened'] as const;
export type PermissionShadowDirection = (typeof PERMISSION_SHADOW_DIRECTIONS)[number];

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
 *       specific rule. Also impossible by construction, and also never explained
 *       away.
 */
export const PERMISSION_SHADOW_CLASSES = [
  'specificity_narrowed',
  'tie_break_safer',
  'specificity_widened',
  'layer_shift',
  'unclassified',
] as const;
export type PermissionShadowClass = (typeof PERMISSION_SHADOW_CLASSES)[number];

/**
 * What a review decided about one recorded disagreement. `pending` is the state
 * every row is written in; the other three are the outcomes of a human looking
 * at it, and they exist separately because "we understand this and it is fine"
 * and "we understand this and it is a bug" must not collapse into one word.
 */
export const PERMISSION_SHADOW_DISPOSITIONS = [
  'pending',
  'expected',
  'defect',
  'accepted',
] as const;
export type PermissionShadowDisposition = (typeof PERMISSION_SHADOW_DISPOSITIONS)[number];

/** Why the flip is not legal yet, in a closed vocabulary. */
export const PERMISSION_SHADOW_BLOCKERS = [
  'window_too_short',
  'too_few_decisions',
  'corpus_incomplete',
  'unexplained_allow_regressions',
] as const;
export type PermissionShadowBlocker = (typeof PERMISSION_SHADOW_BLOCKERS)[number];

/**
 * The quantified exit for the soak (plan §7 W5 acceptance 2, second review
 * §6.6). Both floors AND the corpus condition are stated so nothing here is a
 * matter of opinion.
 */
export const PERMISSION_SHADOW_SOAK = {
  minimumDays: 14,
  minimumDecisions: 500,
} as const;

/**
 * Every rule class the checked-in golden corpus defines
 * (`packages/agent-core/src/permissions/__tests__/fixtures/golden-corpus.ts`).
 *
 * It lives HERE rather than in the fixture because {@link permissionShadowReadiness}
 * consumes it: the coverage requirement is part of the exit bar, and a
 * requirement that only exists inside a test directory cannot be read by the
 * report a person runs before the flip. The corpus imports this list and asserts
 * it covers every entry, so the two cannot drift — the fixture still owns the
 * CASES, this owns the CONTRACT.
 */
export const GOLDEN_RULE_CLASSES = [
  'builtin-default',
  'settings-tier-broadening',
  'posture-blanket-ask',
  'posture-granted-folder-write',
  'posture-full-access',
  'folder-grant-read',
  'folder-grant-prefix-boundary',
  'nested-folder-grant',
  'agent-key-connection',
  'capability-tool-decision',
  'capability-scoped-policy',
  'capability-scope-outside-grant',
  'session-standing-grant',
  'hardline-blocklist',
  'unmatched-fallthrough',
  'equal-specificity-tie',
] as const;
export type GoldenRuleClass = (typeof GOLDEN_RULE_CLASSES)[number];

/** The soak's counters, read in the two directions the plan asks them to be read in. */
export interface PermissionShadowReport {
  /** Every shadow evaluation performed, agreements included. */
  readonly decisionsObserved: number;
  /** Rows where the two evaluators produced different effects. */
  readonly disagreements: number;
  readonly tightened: number;
  readonly widened: number;
  /** Widened rows that no review has explained. The number that must reach 0. */
  readonly unexplainedAllowRegressions: number;
  readonly byClass: Partial<Record<PermissionShadowClass, number>>;
  /** The oldest observation in the window, or null when nothing was recorded. */
  readonly observationStartedAt: string | null;
  /** Golden-corpus rule classes seen at least once. */
  readonly corpusClassesExercised: readonly string[];
}

export interface PermissionShadowReadiness {
  readonly ready: boolean;
  readonly observedDays: number;
  readonly blockers: readonly PermissionShadowBlocker[];
}

/**
 * Whether a recorded row counts as EXPLAINED for the exit bar.
 *
 * Two classes are explained by construction: both can only tighten, so neither
 * can turn into an allow-regression however many of them accumulate. Everything
 * else needs a person, and `pending` is not a person.
 */
export function permissionShadowExplained(row: {
  readonly class: PermissionShadowClass;
  readonly disposition: PermissionShadowDisposition;
}): boolean {
  if (row.class === 'specificity_narrowed' || row.class === 'tie_break_safer') return true;
  return row.disposition !== 'pending';
}

/** One recorded disagreement, reduced to the fields the counters are folded from. */
export interface PermissionShadowRowSummary {
  readonly direction: PermissionShadowDirection;
  readonly class: PermissionShadowClass;
  readonly disposition: PermissionShadowDisposition;
  readonly corpusClass: string | null;
}

/**
 * Fold recorded rows into the report.
 *
 * The ONE implementation, called by the store (which SELECTs through drizzle)
 * and by the report script (which SELECTs through `node:sqlite`). Only the query
 * differs between them; the arithmetic and the definition of "explained" do not,
 * which is the whole reason this function exists rather than a second loop in
 * each caller.
 */
export function summarizePermissionShadowRows(input: {
  readonly rows: readonly PermissionShadowRowSummary[];
  /** Total shadow evaluations counted, agreements included. */
  readonly decisionsObserved: number;
  /** `YYYY-MM-DD` of the oldest counted day, or null when nothing was counted. */
  readonly firstObservedDay: string | null;
}): PermissionShadowReport {
  const byClass: Partial<Record<PermissionShadowClass, number>> = {};
  const corpusClasses = new Set<string>();
  let tightened = 0;
  let widened = 0;
  let unexplainedAllowRegressions = 0;

  for (const row of input.rows) {
    byClass[row.class] = (byClass[row.class] ?? 0) + 1;
    if (row.corpusClass !== null && row.corpusClass.length > 0) corpusClasses.add(row.corpusClass);
    if (row.direction === 'widened') {
      widened += 1;
      if (!permissionShadowExplained(row)) unexplainedAllowRegressions += 1;
    } else {
      tightened += 1;
    }
  }

  return {
    decisionsObserved: input.decisionsObserved,
    disagreements: input.rows.length,
    tightened,
    widened,
    unexplainedAllowRegressions,
    byClass,
    observationStartedAt:
      input.firstObservedDay === null ? null : `${input.firstObservedDay}T00:00:00.000Z`,
    corpusClassesExercised: [...corpusClasses].sort(),
  };
}

/**
 * Read the soak's exit bar off the report. Pure, so the answer is the same in a
 * test, in the report script and on a screen — and so "are we ready?" can never
 * be answered by someone eyeballing the counters.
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
  if (!input.corpusClasses.every((entry) => exercised.has(entry))) {
    blockers.push('corpus_incomplete');
  }
  if (input.report.unexplainedAllowRegressions > 0) {
    blockers.push('unexplained_allow_regressions');
  }
  return { ready: blockers.length === 0, observedDays, blockers };
}

/** What each blocker means, in the words a person can act on. */
const BLOCKER_SENTENCE: Record<PermissionShadowBlocker, string> = {
  window_too_short: `the observation window is younger than ${PERMISSION_SHADOW_SOAK.minimumDays} days`,
  too_few_decisions: `fewer than ${PERMISSION_SHADOW_SOAK.minimumDecisions} shadow decisions have been observed`,
  corpus_incomplete: 'some golden-corpus rule classes have never been exercised',
  unexplained_allow_regressions: 'allow-regressions are still waiting on a review disposition',
};

/**
 * The report as text.
 *
 * AGGREGATES ONLY, and that is a redaction rule rather than a formatting choice:
 * a recorded row carries the permission TARGET, which is a filesystem path or a
 * capability plus a recipient. Those belong on the Log rail beside the call they
 * were about, where the person reading already has access to them — not in a
 * diagnostic anyone might paste into an issue. Nothing below prints a target, a
 * permission key, an agent id or a run id.
 */
export function formatPermissionShadowReport(input: {
  readonly report: PermissionShadowReport;
  readonly readiness: PermissionShadowReadiness;
  readonly corpusClasses: readonly string[];
}): string {
  const { report, readiness } = input;
  const exercised = new Set(report.corpusClassesExercised);
  const missing = input.corpusClasses.filter((entry) => !exercised.has(entry));
  const lines: string[] = [
    'Permission shadow soak',
    '',
    `  window opened          ${report.observationStartedAt ?? '(nothing recorded yet)'}`,
    `  observed for           ${readiness.observedDays.toFixed(1)} days (floor ${PERMISSION_SHADOW_SOAK.minimumDays})`,
    `  decisions observed     ${report.decisionsObserved} (floor ${PERMISSION_SHADOW_SOAK.minimumDecisions})`,
    `  disagreements          ${report.disagreements}`,
    `    tightened            ${report.tightened}   (allow -> ask/deny; never dangerous)`,
    `    widened              ${report.widened}   (ask/deny -> allow; the allow-regression)`,
    `  unexplained widened    ${report.unexplainedAllowRegressions}   (must reach 0)`,
    '',
    '  by class',
  ];
  for (const entry of PERMISSION_SHADOW_CLASSES) {
    lines.push(`    ${entry.padEnd(21)}${report.byClass[entry] ?? 0}`);
  }
  lines.push(
    '',
    `  corpus classes         ${report.corpusClassesExercised.length}/${input.corpusClasses.length} exercised`
  );
  for (const entry of missing) lines.push(`    never exercised      ${entry}`);
  lines.push('');
  if (readiness.ready) {
    lines.push('  READY — the flip is allowed. Set WORKSMITH_PERMISSION_EVALUATOR=specificity.');
  } else {
    lines.push('  NOT READY — the flip is blocked by:');
    for (const blocker of readiness.blockers) {
      lines.push(`    ${blocker.padEnd(31)}${BLOCKER_SENTENCE[blocker]}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
