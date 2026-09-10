import { describe, expect, it } from 'vitest';
import {
  approvalGrantCategorySchema,
  approvalGrantSchema,
  compiledRulesetSchema,
  grantModeSchema,
  permissionDecisionSchema,
  permissionEvaluationInputSchema,
} from '../src/index.js';

const timestamp = '2026-07-21T09:00:00.000Z';

describe('compiledRulesetSchema', () => {
  const valid = {
    agentId: 'assistant',
    layers: [
      { layer: 'defaults', rules: [{ permission: 'fs.read', pattern: '**', action: 'allow' }] },
      { layer: 'session', rules: [{ permission: 'fs.write', pattern: 'a/*', action: 'allow' }] },
    ],
    hardlineBlocklist: [{ permission: 'fs.write', pattern: '/etc/**', action: 'deny' }],
  };

  it('parses a flattened runtime-ready ruleset', () => {
    expect(() => compiledRulesetSchema.parse(valid)).not.toThrow();
  });

  it('accepts an empty ruleset (no layers, no hardline)', () => {
    expect(() =>
      compiledRulesetSchema.parse({ agentId: 'assistant', layers: [], hardlineBlocklist: [] })
    ).not.toThrow();
  });

  it('rejects a hardline rule whose action is not deny', () => {
    expect(() =>
      compiledRulesetSchema.parse({
        ...valid,
        hardlineBlocklist: [{ permission: 'fs.write', pattern: '/etc/**', action: 'allow' }],
      })
    ).toThrow();
  });

  it('rejects unknown keys (strict)', () => {
    expect(() => compiledRulesetSchema.parse({ ...valid, extra: true })).toThrow();
  });
});

describe('permissionEvaluationInputSchema', () => {
  it('parses a permission/target pair', () => {
    expect(() =>
      permissionEvaluationInputSchema.parse({ permission: 'fs.write', target: '/a/b.md' })
    ).not.toThrow();
  });

  it('rejects an empty permission', () => {
    expect(() =>
      permissionEvaluationInputSchema.parse({ permission: '', target: '/a/b.md' })
    ).toThrow();
  });

  it('rejects an empty target', () => {
    expect(() =>
      permissionEvaluationInputSchema.parse({ permission: 'fs.write', target: '' })
    ).toThrow();
  });

  it('rejects unknown keys (strict)', () => {
    expect(() =>
      permissionEvaluationInputSchema.parse({ permission: 'fs.write', target: '/a', extra: 1 })
    ).toThrow();
  });
});

describe('permissionDecisionSchema', () => {
  it('parses an ordinary rule match', () => {
    expect(() =>
      permissionDecisionSchema.parse({
        effect: 'allow',
        matchedLayer: 'session',
        matchedRuleId: 'rule-1',
      })
    ).not.toThrow();
  });

  it('parses the hardline sentinel', () => {
    expect(() =>
      permissionDecisionSchema.parse({
        effect: 'deny',
        matchedLayer: 'hardline',
        matchedRuleId: 'hardline',
      })
    ).not.toThrow();
  });

  it('parses the default (no-match) sentinel', () => {
    expect(() =>
      permissionDecisionSchema.parse({
        effect: 'ask',
        matchedLayer: 'default',
        matchedRuleId: 'default',
      })
    ).not.toThrow();
  });

  it('rejects an out-of-range effect', () => {
    expect(() =>
      permissionDecisionSchema.parse({
        effect: 'maybe',
        matchedLayer: 'default',
        matchedRuleId: 'default',
      })
    ).toThrow();
  });
});

describe('grantModeSchema', () => {
  it('accepts once, chat and always', () => {
    expect(grantModeSchema.parse('once')).toBe('once');
    expect(grantModeSchema.parse('chat')).toBe('chat');
    expect(grantModeSchema.parse('always')).toBe('always');
  });

  it('rejects any other mode', () => {
    expect(() => grantModeSchema.parse('session')).toThrow();
  });
});

describe('approvalGrantCategorySchema', () => {
  it('covers the closed approval category set', () => {
    expect(approvalGrantCategorySchema.options).toEqual([
      'file_write',
      'file_edit',
      'file_read',
      'folder_access',
      'shell_command',
      'app_action',
    ]);
  });
});

describe('approvalGrantSchema', () => {
  const valid = {
    id: 'grant-1',
    agentId: 'assistant',
    sourceApprovalId: 'approval-1',
    category: 'file_write' as const,
    permissionKey: 'fs.write',
    pattern: '~/Design/**',
    createdAt: timestamp,
  };

  it('parses a minimal grant and defaults optional fields', () => {
    const parsed = approvalGrantSchema.parse(valid);
    expect(parsed.commandFamily).toBeNull();
    expect(parsed.constraints).toBeNull();
    expect(parsed.scope).toEqual({ kind: 'agent' });
    expect(parsed.expiresAt).toBeNull();
  });

  it('accepts a chat scope only with an opaque chat id', () => {
    expect(
      approvalGrantSchema.parse({
        ...valid,
        scope: { kind: 'chat', chatScopeId: 'chat-scope-1' },
      }).scope
    ).toEqual({ kind: 'chat', chatScopeId: 'chat-scope-1' });
    expect(() => approvalGrantSchema.parse({ ...valid, scope: { kind: 'chat' } })).toThrow();
    expect(() =>
      approvalGrantSchema.parse({
        ...valid,
        scope: { kind: 'agent', chatScopeId: 'chat-scope-1' },
      })
    ).toThrow();
  });

  it('parses a soft-revoked grant (expiresAt set)', () => {
    expect(() => approvalGrantSchema.parse({ ...valid, expiresAt: timestamp })).not.toThrow();
  });

  it('rejects an out-of-range category', () => {
    expect(() => approvalGrantSchema.parse({ ...valid, category: 'saas_write' })).toThrow();
  });

  it('rejects unknown keys (strict)', () => {
    expect(() => approvalGrantSchema.parse({ ...valid, extra: true })).toThrow();
  });
});
