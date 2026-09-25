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

describe('task relay permissions (L1-4)', () => {
  const relayCalls = ['task.status', 'task.message', 'task.stop'].map((permission) => ({
    permission,
    target: 'task:task-child',
  }));

  it.each([
    'ask-before-changes',
    'approve-in-granted',
    'full-access',
  ] as const)('allows the three relay tools with no card under %s', (posture) => {
    const compiled = compileRulesetForAgent(input({ posture }));
    for (const relay of relayCalls) {
      expect(evaluatePermission(relay, compiled).effect).toBe('allow');
      expect(standingGrantExpressible(relay.permission)).toBe(false);
    }
  });

  it('states the allows as named default rules, so a later user rule can override them', () => {
    const compiled = compileRulesetForAgent(input());
    const ids = compiled.layers.flatMap((layer) => layer.rules.map((rule) => rule.id));
    expect(ids).toEqual(
      expect.arrayContaining([
        'builtin:defaults:task.status',
        'builtin:defaults:task.message',
        'builtin:defaults:task.stop',
      ])
    );
  });
});
