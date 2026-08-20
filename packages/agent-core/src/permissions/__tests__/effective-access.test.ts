import type {
  CompiledRuleset,
  EffectiveAccessProjection,
  HardlineRule,
  PermissionRule,
  RulesetLayerTag,
} from '@worksmith/protocol';
import { EFFECTIVE_ACCESS_MAX_ENTRIES, effectiveAccessProjectionSchema } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import {
  EFFECTIVE_ACCESS_ANY_TARGET,
  EFFECTIVE_ACCESS_CAPABILITY_FAMILIES,
  EFFECTIVE_ACCESS_FAMILIES,
  EFFECTIVE_ACCESS_FS_FAMILIES,
  type EffectiveAccessProbe,
  projectEffectiveAccess,
  workspaceScope,
} from '../effective-access.js';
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

const GRANT = '/home/tester/Design';
const GRANT_TARGET = `${GRANT}/(any file)`;

/** A layered ruleset shaped like the compiler's output for a real agent. */
const LAYERED = ruleset(
  [
    layer('defaults', [
      { permission: 'fs.read', pattern: '**', action: 'allow' },
      { permission: 'shell.run', pattern: '**', action: 'ask' },
      { permission: 'capability.execute', pattern: '**', action: 'ask' },
      { permission: 'capability.search', pattern: '**', action: 'allow' },
      { permission: 'web.fetch', pattern: '**', action: 'ask' },
      { permission: 'a2a.message', pattern: '**', action: 'allow' },
    ]),
    layer('posture', [
      { permission: 'fs.write', pattern: '**', action: 'ask' },
      { permission: 'fs.edit', pattern: '**', action: 'ask' },
      { permission: 'fs.overwrite', pattern: '**', action: 'ask' },
    ]),
    layer('card', [
      { permission: 'fs.read', pattern: `${GRANT}/**`, action: 'allow' },
      { permission: 'fs.write', pattern: `${GRANT}/**`, action: 'allow' },
      { permission: 'app.read', pattern: 'conn.gmail', action: 'allow' },
      { permission: 'app.delete', pattern: 'conn.gmail', action: 'deny' },
      {
        permission: 'capability.execute',
        pattern: 'capability:composio/GMAIL_SEND',
        action: 'deny',
      },
    ]),
    layer('session', [{ permission: 'fs.overwrite', pattern: `${GRANT}/**`, action: 'allow' }]),
  ],
  [{ permission: 'fs.write', pattern: '/app-data/**', action: 'deny' }]
);

const GRANT_PROBE: EffectiveAccessProbe = {
  scope: { kind: 'folder', id: 'grant-1', label: GRANT, target: GRANT_TARGET },
  families: EFFECTIVE_ACCESS_FS_FAMILIES,
};

function entry(projection: EffectiveAccessProjection, family: string, scopeId: string) {
  return projection.entries.find(
    (candidate) => candidate.family === family && candidate.scope.id === scopeId
  );
}

describe('projectEffectiveAccess', () => {
  it('always answers every family at the unscoped baseline, first', () => {
    const projection = projectEffectiveAccess({
      agentId: 'assistant',
      ruleset: LAYERED,
      probes: [],
    });

    expect(projection.agentId).toBe('assistant');
    expect(projection.omittedScopes).toBe(0);
    expect(projection.entries).toHaveLength(EFFECTIVE_ACCESS_FAMILIES.length);
    expect(projection.entries.map((row) => row.family)).toEqual([...EFFECTIVE_ACCESS_FAMILIES]);
    for (const row of projection.entries) {
      expect(row.scope).toEqual(workspaceScope());
      expect(row.scope.target).toBe(EFFECTIVE_ACCESS_ANY_TARGET);
    }
  });

  it('validates against the channel schema', () => {
    const projection = projectEffectiveAccess({
      agentId: 'assistant',
      ruleset: LAYERED,
      probes: [GRANT_PROBE],
    });

    expect(effectiveAccessProjectionSchema.safeParse(projection).success).toBe(true);
  });

  it('names the source that decided each row in the §4.4 vocabulary', () => {
    const projection = projectEffectiveAccess({
      agentId: 'assistant',
      ruleset: LAYERED,
      probes: [GRANT_PROBE],
    });

    // Built-in default rule.
    expect(entry(projection, 'fs.read', 'workspace')).toMatchObject({
      effect: 'allow',
      source: { kind: 'rule', layer: 'defaults' },
    });
    // The posture the user chose.
    expect(entry(projection, 'fs.write', 'workspace')).toMatchObject({
      effect: 'ask',
      source: { kind: 'policy', layer: 'posture' },
    });
    // The folder grant (card layer).
    expect(entry(projection, 'fs.write', 'grant-1')).toMatchObject({
      effect: 'allow',
      source: { kind: 'policy', layer: 'card' },
    });
    // A standing "Always allow" grant.
    expect(entry(projection, 'fs.overwrite', 'grant-1')).toMatchObject({
      effect: 'allow',
      source: { kind: 'grant', layer: 'session' },
    });
    // Nothing matched — the evaluator's own ask default.
    expect(entry(projection, 'app.write', 'workspace')).toMatchObject({
      effect: 'ask',
      source: { kind: 'default', layer: 'default' },
    });
  });

  it('reports a hardline deny as the hardline, not as a rule', () => {
    const projection = projectEffectiveAccess({
      agentId: 'assistant',
      ruleset: LAYERED,
      probes: [
        {
          scope: {
            kind: 'folder',
            id: 'grant-app-data',
            label: '/app-data',
            target: '/app-data/worksmith.db',
          },
          families: EFFECTIVE_ACCESS_FS_FAMILIES,
        },
      ],
    });

    expect(entry(projection, 'fs.write', 'grant-app-data')).toMatchObject({
      effect: 'deny',
      source: { kind: 'hardline', layer: 'hardline', ruleId: 'hardline' },
    });
  });

  it('passes the evaluator rule id through rather than minting one', () => {
    const projection = projectEffectiveAccess({
      agentId: 'assistant',
      ruleset: LAYERED,
      probes: [GRANT_PROBE],
    });

    for (const row of projection.entries) {
      const verdict = evaluatePermission(
        { permission: row.family, target: row.scope.target },
        LAYERED
      );
      expect(row.source.ruleId).toBe(verdict.matchedRuleId);
      expect(row.source.layer).toBe(verdict.matchedLayer);
    }
  });

  /**
   * THE PROPERTY (plan §4.4, review finding 18). Every row must be replayable:
   * asking the gate's own evaluator the same (family, target) question has to
   * produce the same effect. It holds by construction — the projection calls the
   * evaluator — and this test is what keeps it that way if anyone ever caches,
   * short-circuits or "optimises" the projection.
   */
  it('never disagrees with the evaluator, for any scope or family', () => {
    const probes: EffectiveAccessProbe[] = [
      GRANT_PROBE,
      {
        scope: { kind: 'folder', id: 'grant-2', label: '/tmp/x', target: '/tmp/x/(any file)' },
        families: EFFECTIVE_ACCESS_FS_FAMILIES,
      },
      {
        scope: { kind: 'connection', id: 'gmail', label: 'gmail', target: 'conn.gmail' },
        families: ['app.read', 'app.write', 'app.send', 'app.delete'],
      },
      {
        scope: {
          kind: 'capability',
          id: 'GMAIL_SEND',
          label: 'GMAIL_SEND',
          target: 'capability:composio/GMAIL_SEND',
        },
        families: EFFECTIVE_ACCESS_CAPABILITY_FAMILIES,
      },
    ];

    const projection = projectEffectiveAccess({ agentId: 'assistant', ruleset: LAYERED, probes });

    expect(projection.entries.length).toBeGreaterThan(EFFECTIVE_ACCESS_FAMILIES.length);
    for (const row of projection.entries) {
      expect(
        evaluatePermission({ permission: row.family, target: row.scope.target }, LAYERED).effect
      ).toBe(row.effect);
    }
    // …and the scoped answers really do differ from the baseline, so the
    // agreement above is not the trivial one.
    expect(entry(projection, 'fs.write', 'grant-1')?.effect).toBe('allow');
    expect(entry(projection, 'fs.write', 'workspace')?.effect).toBe('ask');
    expect(entry(projection, 'capability.execute', 'GMAIL_SEND')?.effect).toBe('deny');
    expect(entry(projection, 'capability.execute', 'workspace')?.effect).toBe('ask');
    expect(entry(projection, 'app.delete', 'gmail')?.effect).toBe('deny');
  });

  it('the unscoped baseline target is reached by no scoped pattern', () => {
    // The baseline's whole meaning is "and everywhere else". A scoped rule that
    // could match it would make the baseline lie in the permissive direction.
    for (const rule of LAYERED.layers.flatMap((entryLayer) => entryLayer.rules)) {
      if (rule.pattern === '**') continue;
      expect(
        evaluatePermission(
          { permission: rule.permission, target: EFFECTIVE_ACCESS_ANY_TARGET },
          ruleset([layer('card', [rule])])
        ).matchedLayer
      ).toBe('default');
    }
  });

  it('omits an overflowing scope WHOLE and reports the count', () => {
    const probes: EffectiveAccessProbe[] = Array.from(
      { length: EFFECTIVE_ACCESS_MAX_ENTRIES },
      (_unused, index) => ({
        scope: {
          kind: 'capability' as const,
          id: `TOOL_${index}`,
          label: `TOOL_${index}`,
          target: `capability:composio/TOOL_${index}`,
        },
        families: EFFECTIVE_ACCESS_CAPABILITY_FAMILIES,
      })
    );

    const projection = projectEffectiveAccess({ agentId: 'assistant', ruleset: LAYERED, probes });

    expect(projection.entries.length).toBeLessThanOrEqual(EFFECTIVE_ACCESS_MAX_ENTRIES);
    expect(projection.omittedScopes).toBeGreaterThan(0);
    expect(
      projection.omittedScopes +
        projection.entries.filter((row) => row.scope.kind === 'capability').length
    ).toBe(EFFECTIVE_ACCESS_MAX_ENTRIES);
    // Every scope that DID land is complete — never half a scope's families.
    const byScope = new Map<string, number>();
    for (const row of projection.entries) {
      byScope.set(row.scope.id, (byScope.get(row.scope.id) ?? 0) + 1);
    }
    expect(byScope.get('workspace')).toBe(EFFECTIVE_ACCESS_FAMILIES.length);
    expect(effectiveAccessProjectionSchema.safeParse(projection).success).toBe(true);
  });
});
