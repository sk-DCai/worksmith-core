import { describe, expect, it } from 'vitest';
import { type CompileRulesetInput, compileRulesetForAgent } from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';
import { evaluatePermissionBySpecificity } from '../evaluate-specificity.js';

const base: CompileRulesetInput = {
  agentId: 'bot',
  posture: 'full-access',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [],
  approvalGrants: [],
  hardlineWritePatterns: [],
};
const root = 'capability:composio/GMAIL_SEND_EMAIL';
describe.each([
  evaluatePermission,
  evaluatePermissionBySpecificity,
])('workspace app ceiling under %s', (evaluate) => {
  it.each([
    'ask',
    'deny',
  ] as const)('workspace %s defeats whole-tool, scoped and standing allows', (mode) => {
    const rules = compileRulesetForAgent({
      ...base,
      capabilityToolDecisions: [
        { toolSlug: 'GMAIL_SEND_EMAIL', mode: 'allow' },
        { toolSlug: 'GMAIL_SEND_EMAIL', mode: 'allow', argScope: 'to=*@example.test' },
      ],
      approvalGrants: [
        { id: 'standing', permissionKey: 'capability.execute', pattern: '**', expiresAt: null },
      ],
      workspaceAppToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode }],
    });
    for (const target of [root, root + '#to=team@example.test'])
      expect(evaluate({ permission: 'capability.execute', target }, rules)).toMatchObject({
        effect: mode,
        matchedRuleId: 'workspace-app:GMAIL_SEND_EMAIL',
      });
    expect(
      evaluate(
        { permission: 'capability.execute', target: 'capability:composio/SLACK_SEND_MESSAGE' },
        rules
      ).effect
    ).toBe('allow');
  });
  it('workspace ask never loosens a bot deny, and workspace allow preserves per-bot policy', () => {
    for (const workspace of ['allow', 'ask'] as const) {
      const rules = compileRulesetForAgent({
        ...base,
        capabilityToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }],
        workspaceAppToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: workspace }],
      });
      expect(evaluate({ permission: 'capability.execute', target: root }, rules).effect).toBe(
        'deny'
      );
    }
  });
});
