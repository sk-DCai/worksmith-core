// The connected-app half of the ruleset (D-A10), proven END TO END through the
// real evaluator rather than by inspecting the compiled rules.
//
// The rules are compiled from one place and matched in another, and the two
// halves agree only if the target string is character-identical: agent-core's
// `capabilityTarget('composio', slug)` stamps it on the CALL and
// `composioCapabilityTarget` stamps it on the RULE. A divergence would fail no
// type — the capability would simply be matched by no rule and fall through to
// the evaluator's `ask` default, turning a `deny` the user set into a card they
// could click through. So every assertion here goes through `evaluatePermission`
// with a target built by agent-core's own function.

import { describe, expect, it } from 'vitest';
import { buildCapabilityCatalog } from '../../tools/capabilities/index.js';
import {
  type CapabilityToolDecisionRow,
  type CompileRulesetInput,
  compileRulesetForAgent,
  composioCapabilityTarget,
} from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';

const baseInput = (overrides: Partial<CompileRulesetInput> = {}): CompileRulesetInput => ({
  agentId: 'atlas',
  posture: 'ask-before-changes',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [],
  approvalGrants: [],
  hardlineWritePatterns: [],
  ...overrides,
});

/**
 * The target agent-core itself would judge this capability under — read off a
 * real catalog descriptor rather than assembled by hand, so the assertion is
 * against the string the CALL carries and not against a second copy of the same
 * assumption.
 */
const targetFromCatalog = (slug: string): string => {
  const catalog = buildCapabilityCatalog({
    sources: [
      {
        sourceId: 'composio',
        sourceName: 'Connected apps',
        capabilities: [{ id: slug, title: slug, inputSchema: { type: 'object', properties: {} } }],
      },
    ],
  });
  const descriptor = catalog.descriptors[0];
  if (descriptor === undefined) throw new Error('the catalog admitted no descriptor');
  return descriptor.target;
};

const decide = (
  decisions: readonly CapabilityToolDecisionRow[],
  slug: string,
  overrides: Partial<CompileRulesetInput> = {}
) =>
  evaluatePermission(
    { permission: 'capability.execute', target: targetFromCatalog(slug) },
    compileRulesetForAgent(baseInput({ capabilityToolDecisions: decisions, ...overrides }))
  );

describe('composioCapabilityTarget', () => {
  it('is byte-identical to the target agent-core stamps on the call', () => {
    expect(composioCapabilityTarget('GMAIL_SEND_EMAIL')).toBe(
      targetFromCatalog('GMAIL_SEND_EMAIL')
    );
  });
});

describe('capability tool decisions in the compiled ruleset', () => {
  it('proves allow, ask and deny each through the real evaluator', () => {
    const decisions: readonly CapabilityToolDecisionRow[] = [
      { toolSlug: 'GMAIL_FETCH_EMAILS', mode: 'allow' },
      { toolSlug: 'GMAIL_CREATE_EMAIL_DRAFT', mode: 'ask' },
      { toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' },
    ];
    expect(decide(decisions, 'GMAIL_FETCH_EMAILS').effect).toBe('allow');
    expect(decide(decisions, 'GMAIL_CREATE_EMAIL_DRAFT').effect).toBe('ask');
    expect(decide(decisions, 'GMAIL_SEND_EMAIL').effect).toBe('deny');
  });

  it('decides in the CARD layer, so it outranks the posture layer above it', () => {
    const decision = decide([{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }], 'GMAIL_SEND_EMAIL');
    expect(decision.matchedLayer).toBe('card');
  });

  it('a per-tool deny survives the full-access posture (D-A5 invariant 5)', () => {
    // `full-access` compiles a blanket `capability.execute ** allow` in the
    // POSTURE layer. The card layer runs after it, so the tool the user said
    // never for stays never — which is the whole reason per-tool policy is
    // stored per tool and not folded into the bucket.
    const decision = decide([{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }], 'GMAIL_SEND_EMAIL', {
      posture: 'full-access',
    });
    expect(decision.effect).toBe('deny');
    expect(decision.matchedLayer).toBe('card');
  });

  it('a per-tool deny survives the full-access settings TIER too', () => {
    const decision = decide([{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }], 'GMAIL_SEND_EMAIL', {
      permissionTier: 'full-access',
    });
    expect(decision.effect).toBe('deny');
  });

  it('leaves an unnamed tool on the default ask rather than allowing it', () => {
    const decision = decide(
      [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'allow' }],
      'SLACK_SEND_MESSAGE'
    );
    expect(decision.effect).toBe('ask');
  });

  it('over-grant regression: one tool’s allow never leaks onto a sibling slug', () => {
    const decisions: readonly CapabilityToolDecisionRow[] = [
      { toolSlug: 'GMAIL_SEND', mode: 'allow' },
    ];
    // `GMAIL_SEND` and `GMAIL_SEND_EMAIL` share a prefix. The rule is a literal
    // pattern, so a prefix is not a match — the second slug must not inherit the
    // first's allow.
    expect(decide(decisions, 'GMAIL_SEND').effect).toBe('allow');
    expect(decide(decisions, 'GMAIL_SEND_EMAIL').effect).toBe('ask');
  });

  it('does not touch capability.search, which reads a local list and asks nothing', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({ capabilityToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }] })
    );
    expect(
      evaluatePermission(
        { permission: 'capability.search', target: targetFromCatalog('GMAIL_SEND_EMAIL') },
        ruleset
      ).effect
    ).toBe('allow');
  });

  it('compiles nothing at all when the workspace has no connected apps', () => {
    const ruleset = compileRulesetForAgent(baseInput());
    const card = ruleset.layers.find((layer) => layer.layer === 'card');
    expect(card?.rules.filter((rule) => rule.permission === 'capability.execute')).toEqual([]);
  });

  it('bounds the compiled capability rules so the hot-path evaluator stays cheap', () => {
    const decisions = Array.from({ length: 2_500 }, (_unused, index) => ({
      toolSlug: `ACME_TOOL_${index}`,
      mode: 'deny' as const,
    }));
    const ruleset = compileRulesetForAgent(baseInput({ capabilityToolDecisions: decisions }));
    const card = ruleset.layers.find((layer) => layer.layer === 'card');
    const rules = card?.rules.filter((rule) => rule.permission === 'capability.execute') ?? [];
    // The cap is on DECISIONS (2 000, matching `APP_LIMITS.tools`), and since
    // A2 a whole-tool decision compiles to a PAIR: the bare target, and the
    // same tool at any argument scope. Both are needed — an outbound call
    // carrying a recipient is judged at the scoped target, so a decision that
    // emitted only the bare rule would stop governing exactly the calls the
    // user set it for. The bound that matters is preserved: the rule count is a
    // fixed multiple of the decision cap, never a function of the catalog.
    expect(rules).toHaveLength(4_000);
    expect(new Set(rules.map((rule) => rule.id)).size).toBe(2_000);
  });

  /*
   * The cap drops rules, and a capability with NO rule falls through to the
   * stated `capability.execute ** ask` default. Taking the first 2 000 in list
   * order therefore silently downgraded a user-set "Never" past the cut into a
   * card they could click through — the same defect the target-string comment
   * in the compiler names, reached from the other end. Strictest-first is what
   * makes the dropped rules the ones whose absence cannot widen anything.
   */
  it('never downgrades a deny to a clickable card by running out of room', () => {
    const decisions: CapabilityToolDecisionRow[] = [
      // 2 000 allows come FIRST, so a naive slice would consume the whole budget
      // before reaching the one decision that has to survive.
      ...Array.from({ length: 2_000 }, (_unused, index) => ({
        toolSlug: `ACME_ALLOW_${String(index).padStart(4, '0')}`,
        mode: 'allow' as const,
      })),
      { toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' },
    ];

    expect(decide(decisions, 'GMAIL_SEND_EMAIL').effect).toBe('deny');
    // And what gets dropped instead is an allow, which falls back to asking —
    // a narrowing, never a widening.
    expect(decide(decisions, 'ACME_ALLOW_1999').effect).toBe('ask');
  });

  it('compiles the same ruleset twice from the same rows, cap or no cap', () => {
    const decisions: CapabilityToolDecisionRow[] = Array.from({ length: 2_100 }, (_u, index) => ({
      toolSlug: `ACME_TOOL_${String(index).padStart(4, '0')}`,
      mode: (index % 3 === 0 ? 'deny' : index % 3 === 1 ? 'ask' : 'allow') as
        | 'deny'
        | 'ask'
        | 'allow',
    }));
    const first = compileRulesetForAgent(baseInput({ capabilityToolDecisions: decisions }));
    const second = compileRulesetForAgent(baseInput({ capabilityToolDecisions: decisions }));
    expect(first.layers).toEqual(second.layers);
  });
});
