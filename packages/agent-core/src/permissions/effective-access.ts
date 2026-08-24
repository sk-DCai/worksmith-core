// The ONE effective-access read model (implementation plan §4.4 "One permission
// read model", §7 W0b; independent-review finding 18).
//
// THE PROBLEM IT EXISTS FOR. "What can this agent do right now" is answerable
// today from three protocol namespaces — `permissions` (posture + folder
// grants), `apps.*ToolMatrix` (per-connection capabilities and per-tool
// overrides) and `approvals` (standing grants). Three derivations of one answer
// on a security surface is not a cosmetic duplication: the screen and the gate
// come to disagree, and the direction they disagree in is the one nobody tests.
// The plan's rule is that a SINGLE projection lands before any wave redraws a
// permissions surface.
//
// WHY IT CANNOT DISAGREE WITH THE GATE. It does not re-implement the ruleset, it
// does not re-derive glob semantics, and it does not read the durable rows a
// second time. It calls {@link evaluatePermission} — the same pure function the
// run gate calls, over the same {@link CompiledRuleset} the compiler handed the
// run — once per (scope × family) pair, and records the verdict together with
// the target the verdict is ABOUT. A row is therefore replayable: ask the gate
// the same (family, target) question and it must answer the same thing. That is
// the property the gate test asserts, and it holds by construction rather than
// by agreement between two hand-written implementations.
//
// THE ONE PLACE THE RULESET IS NOT THE WHOLE GATE. A file call passes the
// compiled ruleset AND the fs tools' folder-grant preflight, and the ruleset
// does not model the second. So the unscoped baseline's fs rows report the
// preflight's refusal rather than the evaluator's verdict — see {@link entryFor}
// — using the list of families the preflight covers, imported from the tools
// rather than restated here.
//
// WHAT A SCOPE IS. Rules are pattern-scoped, so a family has no single answer:
// `fs.write` may be allowed inside a granted folder and ask everywhere else.
// A scope is therefore a concrete target plus the identity of the thing it
// stands for, and the CALLER supplies them — the caller is the side that knows
// how the compiler spells a pattern (`<grant>/**`, `conn.<id>`,
// `capability:composio/<SLUG>`), and inventing those strings here would be the
// parallel derivation this module exists to prevent. The one scope this module
// does mint is {@link workspaceScope}: the unscoped baseline, probed at a target
// no path-, connection- or capability-shaped pattern can match, which is exactly
// what "and everywhere else?" means.

import type {
  CompiledRuleset,
  EffectiveAccessEntry,
  EffectiveAccessProjection,
  EffectiveAccessScope,
  EffectiveAccessSourceKind,
  PermissionMatchedLayer,
} from '@worksmith/protocol';
import { EFFECTIVE_ACCESS_MAX_ENTRIES } from '@worksmith/protocol';

import { A2A_MESSAGE_PERMISSION_KEY } from '../tools/a2a/permission-keys.js';
import {
  CAPABILITY_EXECUTE_PERMISSION_KEY,
  CAPABILITY_SEARCH_PERMISSION_KEY,
} from '../tools/capabilities/permission-keys.js';
import { WEB_FETCH_PERMISSION_KEY } from '../tools/fetch/permission-keys.js';
import {
  FS_GRANT_GATED_PERMISSION_KEYS,
  FS_OVERWRITE_PERMISSION_KEY,
  type FsPermissionKey,
} from '../tools/fs/permission-keys.js';
import { SHELL_RUN_PERMISSION_KEY } from '../tools/shell/permission-keys.js';
import { evaluatePermission } from './evaluate-permission.js';
import { evaluateDual } from './shadow-eval.js';

/**
 * The filesystem families. Imported constants where one exists; `fs.read` /
 * `fs.write` / `fs.edit` are members of `FsPermissionKey` with no exported
 * value, so they are spelled here and pinned to that union by
 * {@link FS_FAMILIES}'s type annotation — a rename of the union member fails
 * this file rather than silently projecting a family the gate never evaluates.
 */
const FS_FAMILIES: readonly FsPermissionKey[] = [
  'fs.read',
  'fs.write',
  'fs.edit',
  FS_OVERWRITE_PERMISSION_KEY,
];

/**
 * The connected-app CAPABILITY families (Regime A). These are keyed by
 * connection (`conn.<id>`), not by capability target, and the compiler emits
 * them from `agent_keys`. No exported constant exists for them, so they are
 * spelled here beside the compiler's own `pushCapability` vocabulary.
 */
const APP_FAMILIES = ['app.read', 'app.write', 'app.send', 'app.delete'] as const;

/**
 * Every family the workspace baseline answers.
 *
 * `doom_loop` is deliberately absent. It is a runtime GUARD key — the gate
 * raises it when a call repeats itself, not when a user grants or withholds
 * something — so listing it beside "can this agent write files" would invite a
 * permissions surface to offer a control over a loop detector. The compiled
 * ruleset still carries its rule; this read model just does not claim it is a
 * capability.
 */
export const EFFECTIVE_ACCESS_FAMILIES: readonly string[] = [
  ...FS_FAMILIES,
  SHELL_RUN_PERMISSION_KEY,
  WEB_FETCH_PERMISSION_KEY,
  CAPABILITY_SEARCH_PERMISSION_KEY,
  CAPABILITY_EXECUTE_PERMISSION_KEY,
  A2A_MESSAGE_PERMISSION_KEY,
  ...APP_FAMILIES,
];

/** The families a path-shaped scope (a folder grant) can meaningfully answer. */
export const EFFECTIVE_ACCESS_FS_FAMILIES: readonly string[] = FS_FAMILIES;

/** The families a connection-shaped scope (an agent key) can answer. */
export const EFFECTIVE_ACCESS_APP_FAMILIES: readonly string[] = APP_FAMILIES;

/** The family a capability-shaped scope (one connected-app tool) can answer. */
export const EFFECTIVE_ACCESS_CAPABILITY_FAMILIES: readonly string[] = [
  CAPABILITY_EXECUTE_PERMISSION_KEY,
];

/**
 * The target the unscoped baseline is probed at.
 *
 * It has to be a string that the SCOPED patterns cannot match while the blanket
 * `**` rules can, because "and everywhere else?" is precisely the question the
 * baseline answers. Every scoped pattern the compiler emits is anchored on a
 * literal prefix — a folder grant on `/` (grant paths are canonical absolute
 * paths), a connection on `conn.`, a capability on `capability:` — and this
 * value begins with none of them, so no arrangement of those rules reaches it.
 * The parenthesis also makes it unmistakable in a log or a UI: it is not a path
 * anyone has, and it is not a pattern.
 */
export const EFFECTIVE_ACCESS_ANY_TARGET = '(unscoped)';

/** The unscoped baseline scope: what this agent may do where nothing is scoped. */
export function workspaceScope(): EffectiveAccessScope {
  return {
    kind: 'workspace',
    id: 'workspace',
    label: 'Anywhere else',
    target: EFFECTIVE_ACCESS_ANY_TARGET,
  };
}

/** One scope plus the families it is asked about. */
export interface EffectiveAccessProbe {
  readonly scope: EffectiveAccessScope;
  readonly families: readonly string[];
}

export interface ProjectEffectiveAccessInput {
  readonly agentId: string;
  /** The SAME compiled ruleset the run gate enforces. */
  readonly ruleset: CompiledRuleset;
  /**
   * Also answer each row with the SPECIFICITY evaluator, and record the second
   * verdict where it differs (plan §7 W5). Off by default, so a caller that
   * knows nothing about shadow mode projects exactly what it projected before.
   *
   * The extra verdict is reported and NEVER substituted: `effect` stays the
   * enforced one on every row, because this projection's contract is that it
   * says what the gate would do, and in shadow mode the gate does last match.
   */
  readonly shadow?: boolean;
  /**
   * The scoped probes, in the order the caller wants them answered. Order is
   * load-bearing: {@link EFFECTIVE_ACCESS_MAX_ENTRIES} truncates the tail, so a
   * caller with more scopes than fit must offer the strictest first — dropping
   * an `allow` understates access, dropping a `deny` overstates it.
   */
  readonly probes: readonly EffectiveAccessProbe[];
}

/**
 * Project one agent's effective access. Pure: no I/O, no mutation of inputs,
 * and every verdict comes from {@link evaluatePermission}.
 *
 * The unscoped baseline is always answered first and always for every family in
 * {@link EFFECTIVE_ACCESS_FAMILIES}, so a caller cannot produce a projection
 * that silently omits a whole family — the shape of "what can this agent do" is
 * fixed here, and the caller only ever ADDS scope detail to it.
 */
export function projectEffectiveAccess(
  input: ProjectEffectiveAccessInput
): EffectiveAccessProjection {
  const all: readonly EffectiveAccessProbe[] = [
    { scope: workspaceScope(), families: EFFECTIVE_ACCESS_FAMILIES },
    ...input.probes,
  ];

  const entries: EffectiveAccessEntry[] = [];
  let omittedScopes = 0;

  for (const probe of all) {
    // A scope whose families would overflow the bound is omitted WHOLE: half a
    // scope's families is a row set that reads as complete and is not, and a
    // surface cannot tell the difference. The count is reported instead.
    if (entries.length + probe.families.length > EFFECTIVE_ACCESS_MAX_ENTRIES) {
      omittedScopes += 1;
      continue;
    }
    for (const family of probe.families) {
      entries.push(entryFor(family, probe.scope, input.ruleset, input.shadow === true));
    }
  }

  return { agentId: input.agentId, entries, omittedScopes };
}

/**
 * The id the folder-grant preflight's refusal is reported under.
 *
 * A sentinel rather than a durable row id, in the same spirit as the evaluator's
 * own `hardline` and `default` — the rule it names is built into the fs tools
 * and there is nothing for a user to revoke. Stated as a constant so a surface
 * can recognise the row and a test can pin it.
 */
export const FS_GRANT_PREFLIGHT_RULE_ID = 'fs.folder-grant-preflight';

/** Membership test over the fs tools' own contract; see the constant's doc. */
const REFUSED_OUTSIDE_GRANTS: ReadonlySet<string> = new Set(FS_GRANT_GATED_PERMISSION_KEYS);

/** One row: the gate's own verdict for this family at this scope's target. */
function entryFor(
  family: string,
  scope: EffectiveAccessScope,
  ruleset: CompiledRuleset,
  shadow: boolean
): EffectiveAccessEntry {
  // THE GATE FOR A FILE CALL IS TWO THINGS, and the ruleset is only one of them.
  //
  // Every fs tool resolves its target inside a folder grant BEFORE it does
  // anything else and answers `out_of_grant` when it cannot
  // ({@link FS_GRANT_GATED_PERMISSION_KEYS}). The compiled ruleset does not
  // model that preflight, so at the unscoped baseline — a target that is inside
  // no grant, by construction — the evaluator happily answered `allow` under a
  // full-access posture for a place no fs call can reach. The always-first
  // "Anywhere else" row then read "Writes to: anywhere else" on an agent that
  // cannot open a single file outside its grants. A read model that OVERSTATES
  // access is worse than one that omits it: this is the row a person checks
  // before deciding what they are comfortable leaving running.
  //
  // Only the unscoped baseline is corrected. A folder scope is probed at a
  // target INSIDE its grant, where the preflight passes and the ruleset's
  // verdict is the whole answer. Nothing here re-derives the preflight — it
  // imports the list of families the preflight covers, and `fs-tools.test.ts`
  // pins that list against the tools themselves.
  if (scope.kind === 'workspace' && REFUSED_OUTSIDE_GRANTS.has(family)) {
    return {
      family,
      scope,
      effect: 'deny',
      source: { kind: 'rule', layer: 'defaults', ruleId: FS_GRANT_PREFLIGHT_RULE_ID },
    };
  }
  const input = { permission: family, target: scope.target };
  // One evaluation when shadow mode is off, and the SAME production verdict
  // either way: `evaluateDual` returns `decideByLastMatch`'s answer verbatim as
  // its `production` field, so turning the second opinion on cannot move a row's
  // reported effect.
  const dual = shadow ? evaluateDual(input, ruleset) : null;
  const decision = dual === null ? evaluatePermission(input, ruleset) : dual.production;
  return {
    family,
    scope,
    effect: decision.effect,
    source: {
      kind: sourceKindFor(decision.matchedLayer),
      layer: decision.matchedLayer,
      ruleId: decision.matchedRuleId,
    },
    ...(dual !== null && dual.disagreement !== null
      ? {
          shadow: {
            effect: dual.shadow.effect,
            layer: dual.shadow.matchedLayer,
            ruleId: dual.shadow.matchedRuleId,
          },
        }
      : {}),
  };
}

/**
 * The §4.4 vocabulary for a matched layer. Lossless — the layer rides beside it
 * verbatim — so this is a label for a surface to render, never a substitute for
 * the evaluator's own answer.
 */
const SOURCE_KIND_BY_LAYER: Readonly<Record<PermissionMatchedLayer, EffectiveAccessSourceKind>> = {
  hardline: 'hardline',
  // Built-in rules and the settings permission tier.
  defaults: 'rule',
  // The approval posture the user chose for this agent.
  posture: 'policy',
  // Folder grants and connected-app per-tool decisions — both user policy.
  card: 'policy',
  // Standing "Always allow" grants.
  session: 'grant',
  // Matched by nothing; the evaluator's own ask default.
  default: 'default',
};

function sourceKindFor(layer: PermissionMatchedLayer): EffectiveAccessSourceKind {
  return SOURCE_KIND_BY_LAYER[layer];
}
