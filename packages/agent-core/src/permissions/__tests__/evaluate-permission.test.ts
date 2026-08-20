import type {
  CompiledRuleset,
  HardlineRule,
  PermissionRule,
  RulesetLayerTag,
} from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import { evaluatePermission } from '../evaluate-permission.js';

function layer(tag: RulesetLayerTag, rules: PermissionRule[]) {
  return { layer: tag, rules };
}

function ruleset(
  layers: CompiledRuleset['layers'],
  hardlineBlocklist: HardlineRule[] = []
): CompiledRuleset {
  return { agentId: 'assistant', layers, hardlineBlocklist };
}

const READ = { permission: 'fs.read', target: '~/Design/hero.md' } as const;
const WRITE = { permission: 'fs.write', target: '~/Design/hero.md' } as const;
const WRITE_ASK = { permission: 'fs.write', pattern: '**', action: 'ask' } as const;

describe('evaluatePermission', () => {
  it('returns ask for an empty ruleset (no match defaults to ask)', () => {
    const decision = evaluatePermission(WRITE, ruleset([]));
    expect(decision.effect).toBe('ask');
    expect(decision.matchedLayer).toBe('default');
    expect(decision.matchedRuleId).toBe('default');
  });

  it('applies a single matching allow rule (read defaults to allow via defaults layer)', () => {
    const rs = ruleset([
      layer('defaults', [{ permission: 'fs.read', pattern: '**', action: 'allow' }]),
    ]);
    const decision = evaluatePermission(READ, rs);
    expect(decision.effect).toBe('allow');
    expect(decision.matchedLayer).toBe('defaults');
  });

  it('matches both the permission field AND the pattern field with wildcards', () => {
    const rs = ruleset([
      layer('card', [{ permission: 'fs.*', pattern: '~/Design/**', action: 'allow' }]),
    ]);
    expect(evaluatePermission(WRITE, rs).effect).toBe('allow');
    // permission matches but pattern does not
    expect(evaluatePermission({ permission: 'fs.write', target: '~/Other/x' }, rs).effect).toBe(
      'ask'
    );
    // pattern matches but permission does not
    expect(evaluatePermission({ permission: 'net.fetch', target: '~/Design/x' }, rs).effect).toBe(
      'ask'
    );
  });

  it('last match wins across layers concatenated in defaults->posture->card->session order', () => {
    const rs = ruleset([
      layer('defaults', [{ permission: 'fs.write', pattern: '**', action: 'ask' }]),
      layer('posture', [{ permission: 'fs.write', pattern: '**', action: 'deny' }]),
      layer('card', [{ permission: 'fs.write', pattern: '~/Design/**', action: 'allow' }]),
    ]);
    const decision = evaluatePermission(WRITE, rs);
    expect(decision.effect).toBe('allow');
    expect(decision.matchedLayer).toBe('card');
  });

  it('last match wins within a single layer (later rule overrides earlier)', () => {
    const rs = ruleset([
      layer('card', [
        { permission: 'fs.write', pattern: '**', action: 'ask' },
        { permission: 'fs.write', pattern: '~/Design/**', action: 'allow' },
      ]),
    ]);
    expect(evaluatePermission(WRITE, rs).effect).toBe('allow');
  });

  it('a session-layer grant flips an earlier ask to allow', () => {
    const rs = ruleset([
      layer('defaults', [{ permission: 'fs.write', pattern: '**', action: 'ask' }]),
      layer('session', [{ permission: 'fs.write', pattern: '~/Design/**', action: 'allow' }]),
    ]);
    expect(evaluatePermission(WRITE, rs).effect).toBe('allow');
  });

  it('posture full-access allows a write outside any granted folder', () => {
    const rs = ruleset([
      layer('defaults', [{ permission: 'fs.write', pattern: '**', action: 'ask' }]),
      layer('posture', [{ permission: 'fs.write', pattern: '**', action: 'allow' }]),
    ]);
    expect(evaluatePermission({ permission: 'fs.write', target: '/etc/anywhere' }, rs).effect).toBe(
      'allow'
    );
  });

  it('read defaults to allow', () => {
    const rs = ruleset([
      layer('defaults', [{ permission: 'fs.read', pattern: '**', action: 'allow' }]),
    ]);
    expect(evaluatePermission(READ, rs).effect).toBe('allow');
  });

  it('hardline match denies and nothing overrides it', () => {
    const rs = ruleset(
      [layer('session', [{ permission: 'fs.write', pattern: '**', action: 'allow' }])],
      [{ permission: 'fs.write', pattern: '/etc/**', action: 'deny' }]
    );
    const decision = evaluatePermission({ permission: 'fs.write', target: '/etc/passwd' }, rs);
    expect(decision.effect).toBe('deny');
    expect(decision.matchedLayer).toBe('hardline');
    expect(decision.matchedRuleId).toBe('hardline');
  });

  it('hardline overrides even when the session layer explicitly allows the same target', () => {
    const rs = ruleset(
      [
        layer('defaults', [{ permission: 'fs.write', pattern: '**', action: 'allow' }]),
        layer('posture', [{ permission: 'fs.write', pattern: '**', action: 'allow' }]),
        layer('card', [{ permission: 'fs.write', pattern: '**', action: 'allow' }]),
        layer('session', [{ permission: 'fs.write', pattern: '**', action: 'allow' }]),
      ],
      [{ permission: 'fs.*', pattern: '**', action: 'deny' }]
    );
    expect(evaluatePermission(WRITE, rs).effect).toBe('deny');
  });

  it('hardline **/*.env deny beats a session allow-everything for a NESTED target (bypass closed)', () => {
    // Exact bypass the DP rewrite closes: the old two-pointer glob returned false
    // for matchesPattern('**/*.env', 'a/b/secrets.env'), so the hardline rule
    // failed to match a nested target and the session allow won. The hardline
    // invariant (D3) requires the deny to hold for arbitrarily nested targets.
    const rs = ruleset(
      [layer('session', [{ permission: '**', pattern: '**', action: 'allow' }])],
      [{ permission: 'fs.write', pattern: '**/*.env', action: 'deny' }]
    );
    const decision = evaluatePermission({ permission: 'fs.write', target: 'a/b/secrets.env' }, rs);
    expect(decision.effect).toBe('deny');
    expect(decision.matchedLayer).toBe('hardline');
    expect(decision.matchedRuleId).toBe('hardline');
  });

  it('the first matching hardline rule wins (deny is deny regardless of which)', () => {
    const rs = ruleset(
      [],
      [
        { permission: 'fs.read', pattern: '**', action: 'deny' },
        { permission: 'fs.write', pattern: '**', action: 'deny' },
      ]
    );
    expect(evaluatePermission(WRITE, rs).matchedLayer).toBe('hardline');
  });

  it('reports a stable rule identifier for the deciding ordinary rule', () => {
    const rs = ruleset([
      layer('card', [
        { permission: 'fs.write', pattern: '**', action: 'ask' },
        { permission: 'fs.write', pattern: '~/Design/**', action: 'allow' },
      ]),
    ]);
    const decision = evaluatePermission(WRITE, rs);
    expect(decision.matchedRuleId).not.toBe('default');
    expect(decision.matchedRuleId).not.toBe('hardline');
    expect(typeof decision.matchedRuleId).toBe('string');
    expect(decision.matchedRuleId.length).toBeGreaterThan(0);
  });

  // Plan §7 W0b item 7 / §5 specificity row. The verdict has to name the rule a
  // person can revoke, not a slot in an array.
  it('reports the DURABLE id the deciding rule carries, not its position', () => {
    const rs = ruleset([
      layer('card', [
        { id: 'folder-grant-7', permission: 'fs.write', pattern: '~/Design/**', action: 'allow' },
      ]),
    ]);
    expect(evaluatePermission(WRITE, rs).matchedRuleId).toBe('folder-grant-7');
  });

  it('the durable id survives rules being inserted above it — the point of not being positional', () => {
    const deciding = {
      id: 'approval-grant-42',
      permission: 'fs.write',
      pattern: '~/Design/**',
      action: 'allow',
    } as const;
    const before = ruleset([layer('session', [deciding])]);
    const after = ruleset([
      layer('defaults', [{ id: 'builtin:defaults:fs.write', ...WRITE_ASK }]),
      layer('session', [
        { id: 'approval-grant-41', permission: 'fs.write', pattern: '~/Other/**', action: 'allow' },
        deciding,
      ]),
    ]);
    // The rule moved from index 0 of the first layer to index 1 of the second.
    // A positional identifier would have changed; a durable one does not.
    expect(evaluatePermission(WRITE, before).matchedRuleId).toBe('approval-grant-42');
    expect(evaluatePermission(WRITE, after).matchedRuleId).toBe('approval-grant-42');
  });

  it('falls back to a positional identifier for a rule assembled with no durable id', () => {
    // The gate's in-run "Always allow" appends exactly this shape before the
    // recompile that reads the `approval_grants` row gives it a real id. It
    // still decides the call, so it still has to be reportable.
    const rs = ruleset([
      layer('session', [{ permission: 'fs.write', pattern: '~/Design/**', action: 'allow' }]),
    ]);
    expect(evaluatePermission(WRITE, rs).matchedRuleId).toBe('session#0');
  });

  it('a hardline match reports the sentinel even when the rule carries an id', () => {
    const rs = ruleset(
      [
        layer('session', [
          { id: 'grant-1', permission: 'fs.write', pattern: '**', action: 'allow' },
        ]),
      ],
      [{ id: 'hardline-1', permission: 'fs.write', pattern: '/etc/**', action: 'deny' }]
    );
    const decision = evaluatePermission({ permission: 'fs.write', target: '/etc/passwd' }, rs);
    expect(decision.matchedLayer).toBe('hardline');
    expect(decision.matchedRuleId).toBe('hardline');
  });

  it('empty permission or empty target in the input is rejected by the schema (never matches silently)', () => {
    // permissionEvaluationInputSchema requires min(1); empty values must not slip through as a match.
    const rs = ruleset([layer('defaults', [{ permission: '**', pattern: '**', action: 'allow' }])]);
    expect(() => evaluatePermission({ permission: '', target: 'x' }, rs)).toThrow();
    expect(() => evaluatePermission({ permission: 'fs.write', target: '' }, rs)).toThrow();
  });

  it('is case sensitive: a differently-cased target does not match a lowercase pattern', () => {
    const rs = ruleset([
      layer('card', [{ permission: 'fs.write', pattern: '~/design/**', action: 'allow' }]),
    ]);
    // target uses capital D; pattern is lowercase -> no match -> default ask
    expect(evaluatePermission(WRITE, rs).effect).toBe('ask');
  });
});
