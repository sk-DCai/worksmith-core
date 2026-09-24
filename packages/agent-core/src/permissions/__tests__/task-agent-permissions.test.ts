import { standingGrantExpressible } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { type CompileRulesetInput, compileRulesetForAgent } from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';

const input = (overrides: Partial<CompileRulesetInput> = {}): CompileRulesetInput => ({
  agentId: 'assistant',
  posture: 'ask-before-changes',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [],
  approvalGrants: [],
  hardlineWritePatterns: [],
  ...overrides,
});
const call = { permission: 'runtime.delegate', target: 'runtime:delegate' };

describe('task agent permission', () => {
  it('asks by default and cannot mint a remembered approval', () => {
    expect(evaluatePermission(call, compileRulesetForAgent(input())).effect).toBe('ask');
    expect(standingGrantExpressible(call.permission)).toBe(false);
  });

  it('allows Full access from either the run posture or settings tier', () => {
    for (const override of [
      { posture: 'full-access' } as const,
      { permissionTier: 'full-access' } as const,
    ]) {
      expect(evaluatePermission(call, compileRulesetForAgent(input(override))).effect).toBe(
        'allow'
      );
    }
  });

  it('does not broaden approve-in-granted into authority to start another task', () => {
    const compiled = compileRulesetForAgent(
      input({
        posture: 'approve-in-granted',
        folderGrants: [{ id: 'folder-1', path: '/work', read: true, write: true }],
      })
    );
    expect(evaluatePermission(call, compiled).effect).toBe('ask');
  });
});
