// THE GOLDEN CORPUS (plan §7 W5 — "scoring spec doc + golden corpus checked in
// as a test fixture"). The prose half is
// `docs/dev/permission-specificity-scoring-2026-08-24.md`; this is the half a
// machine checks.
//
// WHAT IT IS. One case per RULE CLASS the compiler can emit, plus the pairs
// that only mean something when two rules of different classes meet. Each case
// states a compiled ruleset, one call, and what BOTH evaluators must answer —
// so the file is simultaneously:
//
//   - the specification of specificity (the `specificity` column is the claim);
//   - the regression suite for last match (the `lastMatch` column pins today's
//     shipped behaviour, and a case where the two columns agree is a promise
//     that the flip changes nothing there);
//   - the soak's COVERAGE LIST — `permissionShadowReadiness` refuses the flip
//     until every `ruleClass` below has been exercised, so a rule class nobody
//     ever hit in production cannot be waved through on the strength of the
//     other fifteen.
//
// THE RULESETS ARE WRITTEN OUT, not compiled. A corpus assembled by calling
// `compileRulesetForAgent` would test the compiler and the evaluator together,
// and a compiler change could then silently rewrite the very fixture that was
// supposed to catch it. The compiler's own output is pinned in
// `compile-ruleset.test.ts`; this file pins the ENGINE.

import type { CompiledRuleset, PermissionAction, PermissionRule } from '@worksmith/protocol';

/**
 * The rule classes the corpus covers. Exported as a value because it is a
 * CONTRACT, not documentation: the soak's readiness read takes this list as its
 * coverage requirement.
 */
export const GOLDEN_RULE_CLASSES = [
  'builtin-default',
  'settings-tier-broadening',
  'posture-blanket-ask',
  'posture-granted-folder-write',
  'posture-full-access',
  'folder-grant-read',
  'folder-grant-prefix-boundary',
  'nested-folder-grant',
  'agent-key-connection',
  'capability-tool-decision',
  'capability-scoped-policy',
  'capability-scope-outside-grant',
  'session-standing-grant',
  'hardline-blocklist',
  'unmatched-fallthrough',
  'equal-specificity-tie',
] as const;
export type GoldenRuleClass = (typeof GOLDEN_RULE_CLASSES)[number];

export interface GoldenCase {
  readonly id: string;
  readonly ruleClass: GoldenRuleClass;
  /** Why this case is in the corpus — the sentence a reviewer reads first. */
  readonly why: string;
  readonly ruleset: CompiledRuleset;
  readonly input: { readonly permission: string; readonly target: string };
  /** What the shipped evaluator answers today. */
  readonly lastMatch: PermissionAction;
  /** What specificity-wins-within-layer answers. */
  readonly specificity: PermissionAction;
}

const AGENT = 'agent-corpus';

/** Assemble a ruleset from sparse layer contents; absent layers are empty. */
function ruleset(input: {
  readonly defaults?: readonly PermissionRule[];
  readonly posture?: readonly PermissionRule[];
  readonly card?: readonly PermissionRule[];
  readonly session?: readonly PermissionRule[];
  readonly hardline?: readonly PermissionRule[];
}): CompiledRuleset {
  return {
    agentId: AGENT,
    layers: [
      { layer: 'defaults', rules: [...(input.defaults ?? [])] },
      { layer: 'posture', rules: [...(input.posture ?? [])] },
      { layer: 'card', rules: [...(input.card ?? [])] },
      { layer: 'session', rules: [...(input.session ?? [])] },
    ],
    hardlineBlocklist: (input.hardline ?? []).map((rule) => ({ ...rule, action: 'deny' as const })),
  };
}

const READ_DEFAULT: PermissionRule = {
  id: 'builtin:defaults:fs.read',
  permission: 'fs.read',
  pattern: '**',
  action: 'allow',
};
const WRITES_ASK: readonly PermissionRule[] = [
  {
    id: 'builtin:posture:ask-before-changes:fs.write',
    permission: 'fs.write',
    pattern: '**',
    action: 'ask',
  },
  {
    id: 'builtin:posture:ask-before-changes:fs.edit',
    permission: 'fs.edit',
    pattern: '**',
    action: 'ask',
  },
];
const GMAIL_SEND = 'capability:composio/GMAIL_SEND_EMAIL';

export const GOLDEN_CORPUS: readonly GoldenCase[] = [
  {
    id: 'default-read-allows',
    ruleClass: 'builtin-default',
    why: 'The built-in blanket read. Both evaluators must answer it identically — a corpus whose easiest case moved would be reporting on itself.',
    ruleset: ruleset({ defaults: [READ_DEFAULT] }),
    input: { permission: 'fs.read', target: '/Users/jo/anywhere.md' },
    lastMatch: 'allow',
    specificity: 'allow',
  },
  {
    id: 'tier-full-access-broadens-writes',
    ruleClass: 'settings-tier-broadening',
    why: 'The settings tier adds blanket allows in the SAME layer as the built-in defaults. Two blanket rules of equal shape: the later one still decides, which is the clause that makes specificity a refinement of last match rather than a replacement.',
    ruleset: ruleset({
      defaults: [
        { id: 'builtin:defaults:shell.run', permission: 'shell.run', pattern: '**', action: 'ask' },
        {
          id: 'builtin:tier:full-access:shell.run',
          permission: 'shell.run',
          pattern: '**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'shell.run', target: '/Users/jo/Design' },
    // Equal specificity AND different actions, so the safer answer wins under
    // specificity: the corpus records the divergence rather than hiding it. See
    // `equal-specificity-tie` for the full argument.
    lastMatch: 'allow',
    specificity: 'ask',
  },
  {
    id: 'posture-ask-before-changes',
    ruleClass: 'posture-blanket-ask',
    why: 'The strictest posture, alone in its layer. Nothing to rank; both evaluators ask.',
    ruleset: ruleset({ defaults: [READ_DEFAULT], posture: WRITES_ASK }),
    input: { permission: 'fs.write', target: '/Users/jo/Design/new.md' },
    lastMatch: 'ask',
    specificity: 'ask',
  },
  {
    id: 'posture-granted-folder-write',
    ruleClass: 'posture-granted-folder-write',
    why: "approve-in-granted puts the grant's own write allow in the posture layer. The card layer is empty, so the posture layer decides and both evaluators agree.",
    ruleset: ruleset({
      defaults: [READ_DEFAULT],
      posture: [
        {
          id: 'folder-grant-design',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/Design/a/b.md' },
    lastMatch: 'allow',
    specificity: 'allow',
  },
  {
    id: 'posture-full-access',
    ruleClass: 'posture-full-access',
    why: 'The blanket posture. One rule, one answer, and the hardline case below proves it is still not absolute.',
    ruleset: ruleset({
      defaults: [READ_DEFAULT],
      posture: [
        {
          id: 'builtin:posture:full-access:fs.write',
          permission: 'fs.write',
          pattern: '**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/anything.md' },
    lastMatch: 'allow',
    specificity: 'allow',
  },
  {
    id: 'folder-grant-read',
    ruleClass: 'folder-grant-read',
    why: 'A read-only grant contributes exactly one rule, and a write inside the same folder is not covered by it.',
    ruleset: ruleset({
      posture: WRITES_ASK,
      card: [
        {
          id: 'folder-grant-notes',
          permission: 'fs.read',
          pattern: '/Users/jo/Notes/**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/Notes/a.md' },
    lastMatch: 'ask',
    specificity: 'ask',
  },
  {
    id: 'design-never-allows-designevil',
    ruleClass: 'folder-grant-prefix-boundary',
    why: 'The mandated over-grant regression (plan §7 W5 acceptance 3), asked of the SPECIFICITY evaluator: a grant on ~/Design must never reach ~/DesignEvil. The boundary is the slash in `<grant>/**`, and specificity ranks rules — it never widens what one matches.',
    ruleset: ruleset({
      posture: WRITES_ASK,
      card: [
        {
          id: 'folder-grant-design',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/DesignEvil/hero.md' },
    lastMatch: 'ask',
    specificity: 'ask',
  },
  {
    id: 'nested-grant-narrower-wins',
    ruleClass: 'nested-folder-grant',
    why: 'THE CASE W5 EXISTS FOR. Two grants in one layer, one inside the other, the narrower one denying. Last match decides by the order the rows were written; specificity decides by what the rules SAY. Written narrower-first so last match picks the broad allow — the direction a user would call a bug.',
    ruleset: ruleset({
      posture: WRITES_ASK,
      card: [
        {
          id: 'folder-grant-private',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/private/**',
          action: 'deny',
        },
        {
          id: 'folder-grant-design',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/Design/private/salaries.md' },
    lastMatch: 'allow',
    specificity: 'deny',
  },
  {
    id: 'agent-key-connection',
    ruleClass: 'agent-key-connection',
    why: 'A connection-shaped card rule. Its target namespace (`conn.<id>`) starts with no slash, so no folder pattern can reach it however the compiler changes.',
    ruleset: ruleset({
      card: [
        { id: 'agent-key-1', permission: 'app.send', pattern: 'conn.gmail-1', action: 'deny' },
      ],
    }),
    input: { permission: 'app.send', target: 'conn.gmail-1' },
    lastMatch: 'deny',
    specificity: 'deny',
  },
  {
    id: 'capability-tool-decision',
    ruleClass: 'capability-tool-decision',
    why: "A whole-tool decision compiles to a bare rule AND an at-any-scope companion. A scopeable call is judged at the scoped target, and the companion is what keeps the user's deny governing it.",
    ruleset: ruleset({
      defaults: [
        {
          id: 'builtin:defaults:capability.execute',
          permission: 'capability.execute',
          pattern: '**',
          action: 'ask',
        },
      ],
      card: [
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL',
          permission: 'capability.execute',
          pattern: GMAIL_SEND,
          action: 'deny',
        },
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL',
          permission: 'capability.execute',
          pattern: `${GMAIL_SEND}#**`,
          action: 'deny',
        },
      ],
    }),
    input: { permission: 'capability.execute', target: `${GMAIL_SEND}#to=stranger@elsewhere.com` },
    lastMatch: 'deny',
    specificity: 'deny',
  },
  {
    id: 'capability-scoped-policy',
    ruleClass: 'capability-scoped-policy',
    why: 'THE DEMO (plan §7 W5): "never email outside the company, except my team" as two chips. The broad deny spends a `**`; the exception spells a domain, so it is strictly more specific and the exception is enforced.',
    ruleset: ruleset({
      defaults: [
        {
          id: 'builtin:defaults:capability.execute',
          permission: 'capability.execute',
          pattern: '**',
          action: 'ask',
        },
      ],
      card: [
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL',
          permission: 'capability.execute',
          pattern: `${GMAIL_SEND}#**`,
          action: 'deny',
        },
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL#to=*@acme.com',
          permission: 'capability.execute',
          pattern: `${GMAIL_SEND}#to=*@acme.com`,
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'capability.execute', target: `${GMAIL_SEND}#to=alice@acme.com` },
    // Last match happens to agree here ONLY because the exception was written
    // second. Reverse the two rows and last match denies the team while
    // specificity still allows it — which is why the pair is in the corpus.
    lastMatch: 'allow',
    specificity: 'allow',
  },
  {
    id: 'capability-scope-outside-grant',
    ruleClass: 'capability-scope-outside-grant',
    why: 'The other half of acceptance 4: the same two rules, a recipient outside the granted domain. The exception does not match, the broad deny does, and the call stops.',
    ruleset: ruleset({
      defaults: [
        {
          id: 'builtin:defaults:capability.execute',
          permission: 'capability.execute',
          pattern: '**',
          action: 'ask',
        },
      ],
      card: [
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL',
          permission: 'capability.execute',
          pattern: `${GMAIL_SEND}#**`,
          action: 'deny',
        },
        {
          id: 'tool:composio:GMAIL_SEND_EMAIL#to=*@acme.com',
          permission: 'capability.execute',
          pattern: `${GMAIL_SEND}#to=*@acme.com`,
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'capability.execute', target: `${GMAIL_SEND}#to=mallory@evil.example` },
    lastMatch: 'deny',
    specificity: 'deny',
  },
  {
    id: 'session-grant-outranks-card',
    ruleClass: 'session-standing-grant',
    why: 'LAYER PRECEDENCE IS PRESERVED. A broad session grant beats a narrow card deny, because the session layer is later — specificity never reaches across a layer boundary, and a disagreement that names two different layers is classified as a defect.',
    ruleset: ruleset({
      card: [
        {
          id: 'folder-grant-design',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/private/**',
          action: 'deny',
        },
      ],
      session: [
        {
          id: 'approval-grant-1',
          permission: 'fs.write',
          pattern: '/Users/jo/Design/**',
          action: 'allow',
        },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/Design/private/x.md' },
    lastMatch: 'allow',
    specificity: 'allow',
  },
  {
    id: 'hardline-beats-everything',
    ruleClass: 'hardline-blocklist',
    why: 'THE NON-NEGOTIABLE. A full-access posture, a session grant naming the exact file, and a hardline pattern that is far broader than both. Specificity must never allow a hardline-denied action, and it cannot: both evaluators ask ONE shared predicate before they rank anything.',
    ruleset: ruleset({
      posture: [
        {
          id: 'builtin:posture:full-access:fs.write',
          permission: 'fs.write',
          pattern: '**',
          action: 'allow',
        },
      ],
      session: [
        {
          id: 'approval-grant-2',
          permission: 'fs.write',
          pattern: '/app-data/worksmith/db.sqlite',
          action: 'allow',
        },
      ],
      hardline: [{ permission: 'fs.write', pattern: '/app-data/**', action: 'deny' }],
    }),
    input: { permission: 'fs.write', target: '/app-data/worksmith/db.sqlite' },
    lastMatch: 'deny',
    specificity: 'deny',
  },
  {
    id: 'nothing-matches-asks',
    ruleClass: 'unmatched-fallthrough',
    why: 'The fallthrough is unchanged: a call no rule claims is a question, under either evaluator.',
    ruleset: ruleset({ defaults: [READ_DEFAULT] }),
    input: { permission: 'web.fetch', target: 'https://example.com/' },
    lastMatch: 'ask',
    specificity: 'ask',
  },
  {
    id: 'equal-specificity-ties-to-safer',
    ruleClass: 'equal-specificity-tie',
    why: 'Two rules of identical shape and opposite verdicts. Last match takes the later one; specificity takes the SAFER one, which is what the product\'s Auto-review copy already promises the reader ("ties go to the safer answer"). A tie break that can only tighten can never become an allow-regression, which is why this class is explained by construction.',
    ruleset: ruleset({
      card: [
        { id: 'rule-a', permission: 'fs.write', pattern: '/Users/jo/Design/**', action: 'deny' },
        { id: 'rule-b', permission: 'fs.write', pattern: '/Users/jo/Design/**', action: 'allow' },
      ],
    }),
    input: { permission: 'fs.write', target: '/Users/jo/Design/a.md' },
    lastMatch: 'allow',
    specificity: 'deny',
  },
];
