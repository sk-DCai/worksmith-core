import type {
  AppToolPolicyMode,
  CompiledRuleset,
  PermissionEvaluationInput,
  PermissionRule,
} from '@worksmith/protocol';
import type { EvaluatedDecision } from './permission-evaluation-types.js';
import { ruleMatches } from './rule-match.js';

/** Workspace rules are ceilings: no per-tool/scoped/standing allow can relax them. */
export function compileWorkspaceAppRules(
  decisions: readonly { readonly toolSlug: string; readonly mode: AppToolPolicyMode }[]
): NonNullable<CompiledRuleset['workspaceAppRules']> {
  return decisions.flatMap((decision) => {
    if (decision.mode === 'allow') return [];
    const root = `capability:composio/${decision.toolSlug}`;
    return [root, `${root}#**`].map((pattern) => ({
      id: `workspace-app:${decision.toolSlug}`,
      permission: 'capability.execute',
      pattern,
      action: decision.mode as 'ask' | 'deny',
    }));
  });
}
const order = { allow: 0, ask: 1, deny: 2 } as const;
export function boundWorkspaceAppDecision(
  input: PermissionEvaluationInput,
  ruleset: CompiledRuleset,
  base: EvaluatedDecision
): EvaluatedDecision {
  if (base.decision.matchedLayer === 'hardline') return base;
  let ceiling: PermissionRule | undefined;
  for (const rule of ruleset.workspaceAppRules ?? []) {
    if (ruleMatches(rule, input) && (!ceiling || order[rule.action] > order[ceiling.action]))
      ceiling = rule;
  }
  if (!ceiling || order[ceiling.action] < order[base.decision.effect]) return base;
  return {
    decision: {
      effect: ceiling.action,
      matchedLayer: 'card',
      matchedRuleId: ceiling.id ?? 'workspace-app',
    },
    rule: ceiling,
    index: null,
  };
}
