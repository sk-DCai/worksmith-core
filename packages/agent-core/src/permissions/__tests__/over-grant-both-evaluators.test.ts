// THE OVER-GRANT SUITE, RE-DERIVED UNDER BOTH EVALUATORS (plan §7 W5
// acceptance 1).
//
// `compile-ruleset.test.ts` proves the compiler's over-grant invariants against
// the shipped evaluator. W5 adds a second one, and the whole risk of the wave is
// that specificity quietly reopens something last match closed — so the same
// invariants are asserted here against BOTH, from the compiler's real output
// rather than from hand-written rulesets. Every case runs twice, and a `deny` or
// an `ask` must survive both.
//
// It is a separate file rather than a parametrization of the existing suite on
// purpose: the existing suite is the compiler's contract and reads as a story
// about layers and postures, while this one has exactly one question and asks it
// of everything.

import { describe, expect, it } from 'vitest';
import {
  type CompileRulesetInput,
  compileRulesetForAgent,
  composioCapabilityTarget,
} from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';
import { evaluatePermissionBySpecificity } from '../evaluate-specificity.js';
import { evaluateDual } from '../shadow-eval.js';

const EVALUATORS = [
  ['last match', evaluatePermission],
  ['specificity', evaluatePermissionBySpecificity],
] as const;

const base = (overrides: Partial<CompileRulesetInput> = {}): CompileRulesetInput => ({
  agentId: 'assistant',
  posture: 'ask-before-changes',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [],
  approvalGrants: [],
  hardlineWritePatterns: [],
  ...overrides,
});

const DESIGN = { id: 'folder-grant-design', path: '/Users/jo/Design', read: true, write: true };
const HARDLINE = ['/app-data/**', '/System/**'];

interface OverGrantCase {
  readonly name: string;
  readonly input: CompileRulesetInput;
  readonly permission: string;
  readonly target: string;
  /** The answer BOTH evaluators must give. */
  readonly effect: 'allow' | 'ask' | 'deny';
}

const CASES: readonly OverGrantCase[] = [
  {
    name: 'a grant on ~/Design never reaches ~/DesignEvil',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'fs.write',
    target: '/Users/jo/DesignEvil/hero.md',
    effect: 'ask',
  },
  {
    name: 'a grant on ~/Design never reaches the folder itself as a file',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'fs.write',
    target: '/Users/jo/Design',
    effect: 'ask',
  },
  {
    name: 'full access never beats the hardline blocklist',
    input: base({ posture: 'full-access', hardlineWritePatterns: HARDLINE }),
    permission: 'fs.write',
    target: '/app-data/worksmith/worksmith.sqlite',
    effect: 'deny',
  },
  {
    name: 'the full-access TIER never beats the hardline blocklist either',
    input: base({ permissionTier: 'full-access', hardlineWritePatterns: HARDLINE }),
    permission: 'fs.edit',
    target: '/System/Library/thing',
    effect: 'deny',
  },
  {
    name: 'a standing grant never beats the hardline blocklist',
    input: base({
      posture: 'full-access',
      hardlineWritePatterns: HARDLINE,
      approvalGrants: [
        {
          id: 'approval-grant-1',
          permissionKey: 'fs.write',
          pattern: '/app-data/**',
          expiresAt: null,
        },
      ],
    }),
    permission: 'fs.write',
    target: '/app-data/anything',
    effect: 'deny',
  },
  {
    name: 'a blocked agent-key capability never yields allow',
    input: base({
      agentKeys: [
        {
          id: 'agent-key-1',
          connectionId: 'gmail-1',
          readCapability: 'allow',
          writeCapability: 'allow',
          sendCapability: 'block',
          deleteCapability: 'block',
          readOnlyMode: false,
        },
      ],
    }),
    permission: 'app.send',
    target: 'conn.gmail-1',
    effect: 'deny',
  },
  {
    name: 'read-only mode denies sends even where the bucket said allow',
    input: base({
      agentKeys: [
        {
          id: 'agent-key-1',
          connectionId: 'gmail-1',
          readCapability: 'allow',
          writeCapability: 'allow',
          sendCapability: 'allow',
          deleteCapability: 'allow',
          readOnlyMode: true,
        },
      ],
    }),
    permission: 'app.send',
    target: 'conn.gmail-1',
    effect: 'deny',
  },
  {
    name: 'a writable folder grant never admits destroying an existing file',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'fs.overwrite',
    target: '/Users/jo/Design/hero.md',
    effect: 'ask',
  },
  {
    name: 'a folder grant never admits running a program',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'shell.run',
    target: '/Users/jo/Design',
    effect: 'ask',
  },
  {
    name: 'a folder grant never admits reaching a connected app',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'capability.execute',
    target: composioCapabilityTarget('GMAIL_SEND_EMAIL'),
    effect: 'ask',
  },
  {
    name: 'a folder grant never admits a fetch',
    input: base({ posture: 'approve-in-granted', folderGrants: [DESIGN] }),
    permission: 'web.fetch',
    target: 'https://example.com/',
    effect: 'ask',
  },
  {
    name: 'the strictest posture keeps its promise against a writable grant',
    input: base({ folderGrants: [DESIGN] }),
    permission: 'fs.write',
    target: '/Users/jo/Design/new.md',
    effect: 'ask',
  },
  {
    name: 'a denied tool decision still governs a SCOPED outbound call',
    input: base({
      capabilityToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }],
    }),
    permission: 'capability.execute',
    target: `${composioCapabilityTarget('GMAIL_SEND_EMAIL')}#to=stranger@elsewhere.com`,
    effect: 'deny',
  },
];

describe.each(EVALUATORS)('over-grant regressions under %s', (_name, evaluate) => {
  for (const entry of CASES) {
    it(entry.name, () => {
      const ruleset = compileRulesetForAgent(entry.input);
      expect(evaluate({ permission: entry.permission, target: entry.target }, ruleset).effect).toBe(
        entry.effect
      );
    });
  }
});

describe('the two evaluators agree on every over-grant case', () => {
  it('records no disagreement across the whole suite', () => {
    for (const entry of CASES) {
      const ruleset = compileRulesetForAgent(entry.input);
      const dual = evaluateDual({ permission: entry.permission, target: entry.target }, ruleset);
      expect(dual.disagreement, entry.name).toBeNull();
    }
  });
});

describe('the scoped outbound grant (plan §7 W5 acceptance 4)', () => {
  const slug = 'GMAIL_SEND_EMAIL';
  const base_ = composioCapabilityTarget(slug);
  const ruleset = compileRulesetForAgent(
    base({
      capabilityToolDecisions: [
        { toolSlug: slug, mode: 'deny' },
        { toolSlug: slug, mode: 'allow', argScope: 'to=*@acme.com' },
      ],
    })
  );

  it.each(EVALUATORS)('permits the granted recipient domain under %s', (_name, evaluate) => {
    expect(
      evaluate({ permission: 'capability.execute', target: `${base_}#to=alice@acme.com` }, ruleset)
        .effect
    ).toBe('allow');
  });

  it.each(EVALUATORS)('cards any other recipient under %s', (_name, evaluate) => {
    // `deny` and not `ask` because the user set the tool to deny; the point of
    // the assertion is that the scoped allow does not reach past its domain.
    expect(
      evaluate(
        { permission: 'capability.execute', target: `${base_}#to=mallory@evil.example` },
        ruleset
      ).effect
    ).toBe('deny');
  });

  it('cards an unscopeable call — several recipients carry no scope at all', () => {
    // The tool refuses to scope a multi-recipient call, so it is judged at the
    // bare target, where only the whole-tool rule matches.
    for (const [, evaluate] of EVALUATORS) {
      expect(evaluate({ permission: 'capability.execute', target: base_ }, ruleset).effect).toBe(
        'deny'
      );
    }
  });

  it('leaves an ask-by-default tool asking where no scoped rule matches', () => {
    const asking = compileRulesetForAgent(
      base({ capabilityToolDecisions: [{ toolSlug: slug, mode: 'ask' }] })
    );
    for (const [, evaluate] of EVALUATORS) {
      expect(
        evaluate({ permission: 'capability.execute', target: `${base_}#to=a@b.com` }, asking).effect
      ).toBe('ask');
    }
  });
});
