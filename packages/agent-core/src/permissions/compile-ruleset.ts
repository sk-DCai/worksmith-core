// The ruleset compiler (W3 §D3) — the TRUST BOUNDARY of the permission system
// (RISK H1/§H7). It turns the durable product rows (agent keys, folder grants,
// posture, settings tier, non-expired approval grants) into the flattened
// {@link CompiledRuleset} the pure evaluator consumes. It reads NO SQLite — the
// caller (apps/desktop/src/agent/permissions/load-run-permissions.ts) hands it
// plain rows. That property is what let this file move here (plan §4.2 M2): it
// imports @worksmith/protocol and the capability tools' own target vocabulary
// and nothing else, so the two halves of one algorithm — compiler and evaluator
// — sit side by side in agent-core and the specificity work (W5) is one
// reviewable diff. Keep it that way: agent-core may depend on protocol alone,
// and a SQLite/electron/app import here fails the package DAG rule, not just
// review. The one intra-package import is deliberate and is the same discipline
// `effective-access.ts` follows — the string a capability rule is matched on is
// spelled by the tool that stamps it on the call, never a second time here.
//
// DURABLE RULE IDS (plan §7 W0b item 7, §5 specificity row). Every rule this
// file emits carries {@link PermissionRule.id}. Where a product row decided the
// rule that id IS the row's primary key, unchanged — so a verdict names a thing
// the user can revoke instead of a position in an array that moves the moment a
// rule is inserted above it. See {@link builtinRuleId} for the rules no row
// produced. This threading changes no effect, no order and no precedence; it is
// the prior no-behaviour-change commit the specificity work is built on.
//
// Layering (enforced order defaults→posture→card→session; last match wins):
//   - defaults:  built-in `fs.read` allow, `doom_loop` ask, `shell.run` ask,
//                plus the settings permission tier's contribution;
//   - posture:   ask-before-changes → writes ask; approve-in-granted → writes
//                allow only INSIDE granted folders; full-access → writes allow;
//                on every posture, REPLACING an existing file is the separate
//                `fs.overwrite` key that only full access allows (see
//                DESTRUCTIVE_KEYS);
//   - card:      Regime A agent-key capabilities + Regime B folder-grant path
//                rules (read/write scoped to `<grant>/**`);
//   - session:   non-expired approval grants (in-run "Always allow" + settings).
//
// A hardline blocklist sits ABOVE every layer: writes/edits to the app's own
// data directory and to OS system directories are unconditionally denied and no
// layer (not even full-access) can override them (hermes tier 1). Running a
// program with its working directory inside one of those is denied there too —
// the blocklist cannot follow a process, but it can refuse to start one where
// the app's own data lives. The MANDATORY
// over-grant regression tests prove: block never yields allow, and a folder grant
// for `~/Design` can never allow `~/DesignEvil` (the compiler appends `/**`
// correctly so the S2 matcher's `**`-across-`/` semantics stay grant-scoped).

import type {
  ApprovalPosture,
  CompiledRuleset,
  HardlineRule,
  PermissionRule,
  RulesetLayer,
} from '@worksmith/protocol';

import {
  CAPABILITY_ANY_SCOPE_SUFFIX,
  CAPABILITY_SCOPE_SEPARATOR,
} from '../tools/capabilities/argument-scope.js';

/** A durable rules row (from the `rules` table), already narrowed to non-hardline. */
export interface RulesetRuleRow {
  /** `rules.id` — the durable identity a verdict reports for this rule. */
  readonly id: string;
  readonly layer: 'defaults' | 'posture' | 'card' | 'session';
  readonly position: number;
  readonly permission: string;
  readonly pattern: string;
  readonly action: 'allow' | 'ask' | 'deny';
}

/** A Regime A agent-key capability row (from `agent_keys`). */
export interface AgentKeyRow {
  /** `agent_keys.id` — the durable identity of the four rules this row emits. */
  readonly id: string;
  readonly connectionId: string;
  readonly readCapability: 'allow' | 'ask' | 'block';
  readonly writeCapability: 'allow' | 'ask' | 'block';
  readonly sendCapability: 'allow' | 'ask' | 'block';
  readonly deleteCapability: 'allow' | 'ask' | 'block';
  readonly readOnlyMode: boolean;
}

/** A Regime B folder-grant row (from `folder_grants`). */
export interface FolderGrantRow {
  /**
   * `folder_grants.id` — the durable identity of every rule this grant emits.
   * One grant emits up to three (read, write, edit) and, on
   * `approve-in-granted`, emits the write pair in the posture layer as well, so
   * this id is deliberately not unique per compiled rule: it names the grant,
   * which is the thing a person revokes.
   */
  readonly id: string;
  /** Canonical absolute folder path the grant covers. */
  readonly path: string;
  readonly read: boolean;
  readonly write: boolean;
}

/**
 * One connected-app TOOL's effective decision for this agent (D-A10).
 *
 * Already collapsed by `AppsCatalogStore.listAgentToolDecisions`: per-tool
 * override, else the class its label inherits from the agent's key, else `ask`
 * when the agent has no key for that app (never `allow`). The collapse happens
 * in the store because that is the same join the Apps matrix renders — computing
 * it a second time here is how the screen and the gate come to disagree about
 * what the user set.
 */
export interface CapabilityToolDecisionRow {
  /** The vendor's tool slug, e.g. `GMAIL_SEND_EMAIL`. */
  readonly toolSlug: string;
  readonly mode: 'allow' | 'ask' | 'deny';
  /**
   * The `{tool, argPredicate}` half of A2, or null/absent for a decision about
   * the whole tool.
   *
   * A scope expression is `<argument>=<value-pattern>` — `to=*@acme.com` — and
   * it is the string a standing "Always allow" on an outbound card writes, and
   * the string the Apps rail shows beside the tool. It is spelled by
   * `argument-scope.ts` at BOTH ends (the tool stamps the same vocabulary onto
   * the call's target) because a divergence would not fail any type: the rule
   * would simply match nothing, and a capability matched by no rule falls
   * through to the evaluator's `ask` — a `deny` the user set becoming a card
   * they can click through.
   */
  readonly argScope?: string | null;
}

/** A non-expired standing approval grant (from `approval_grants`). */
export interface ApprovalGrantRow {
  /** `approval_grants.id` — the durable identity of the session rule it emits. */
  readonly id: string;
  readonly permissionKey: string;
  readonly pattern: string;
  readonly expiresAt: string | null;
}

/** The coarse settings permission tier (from `settings`). */
export type PermissionTier = 'default' | 'auto-review' | 'full-access';

export interface CompileRulesetInput {
  readonly agentId: string;
  readonly posture: ApprovalPosture;
  readonly permissionTier: PermissionTier;
  readonly agentKeys: readonly AgentKeyRow[];
  readonly folderGrants: readonly FolderGrantRow[];
  readonly approvalGrants: readonly ApprovalGrantRow[];
  /**
   * Per-tool decisions for the workspace's connected apps (D-A10). OPTIONAL and
   * defaulting to none, so a caller that knows nothing about connected apps —
   * every existing test, and every composition without a Composio key —
   * compiles exactly the ruleset it compiled before.
   */
  readonly capabilityToolDecisions?: readonly CapabilityToolDecisionRow[];
  /**
   * Absolute path patterns that must be denied for writes/edits no matter what
   * (the app's own data dir + OS system dirs). Supplied by the desktop
   * composition; kept out of the compiler so the pure logic stays testable.
   * Each entry is matched as-is against the write/edit target (append `/**`
   * yourself to cover a directory subtree).
   */
  readonly hardlineWritePatterns: readonly string[];
}

/**
 * Write-class permission keys a folder grant admits: putting bytes where there
 * were none. `fs.overwrite` is deliberately NOT here — see {@link DESTRUCTIVE_KEYS}.
 */
const WRITE_KEYS = ['fs.write', 'fs.edit'] as const;

/**
 * Every key that can put bytes on disk, including the destructive one. The
 * hardline blocklist and the two blanket-allow surfaces (`full-access` posture,
 * `full-access` tier) must cover ALL of them, or `fs.overwrite` would be denied
 * nowhere and allowed nowhere.
 *
 * `fs.overwrite` is the key a `fs.write`/`fs.edit` call carries when the target
 * already exists (classified at the gate from real filesystem state). Neither
 * the `approve-in-granted` posture NOR the card layer's folder-grant rules
 * allow it: a writable folder grant admits creating files, not destroying the
 * ones already there, so an overwrite falls through to the evaluator's ask
 * default (E2E finding F-10 — inside a writable grant an overwrite raised no
 * card at all, and `IRREPLACEABLE,999` became `zzz,1` with nothing asked).
 * "Always allow this" on that card mints a standing `fs.overwrite` grant, which
 * the session layer turns into an allow for the folder — so the question is
 * asked once per folder, not once per file.
 */
const DESTRUCTIVE_KEYS = ['fs.write', 'fs.edit', 'fs.overwrite'] as const;

/**
 * Running a program. Its own class, listed separately from every filesystem key
 * because the surfaces that broaden filesystem permission were all written
 * about FILES and must not silently pick this up.
 *
 * A folder grant is the case that matters. It says "the agent may put files
 * here", and the `approve-in-granted` posture turns that into a write allow
 * scoped to `<grant>/**`. Nothing equivalent is true of a command: a grant is a
 * statement about paths, and a running process is not reached through a path
 * check — `curl`, a write to `/etc` and a `cd /` are not paths the pattern can
 * refuse. So no folder grant and no posture short of `full-access` admits one,
 * and the compiled answer stays `ask`.
 *
 * `full-access` DOES admit it, and that is a deliberate reading of the product's
 * own words: the setting says "works without asking", not "writes files without
 * asking". A tier that excluded commands would put a card in front of every
 * command for a user who has explicitly asked for none, which teaches people to
 * click through cards — the failure mode the whole approval system exists to
 * avoid. The hardline blocklist still applies.
 */
const EXECUTION_KEYS = ['shell.run'] as const;

/**
 * Reaching a connected app. A THIRD class, listed apart from both the
 * filesystem keys and the execution key, because the surfaces that broaden
 * either of those were written about files and processes on THIS computer.
 *
 * The folder-grant argument that excluded `shell.run` applies here with nothing
 * left over, and one step more forcefully: a command at least has a working
 * directory the grant can bound, and a capability has no path at all. There is
 * no sense in which `approve-in-granted` could describe it, so no grant and no
 * posture short of `full-access` admits one and the compiled answer stays
 * `ask`.
 *
 * `full-access` DOES admit it, on the same reading as a command: the setting
 * says "works without asking", and a tier that excluded connected apps would
 * put a card in front of every one for a user who has explicitly asked for
 * none — which teaches people to click through cards, the failure mode the
 * whole approval system exists to avoid.
 *
 * NOT in {@link compileHardlineBlocklist}. That list is absolute PATHS, and a
 * capability target (`capability:<app>/<capability>`) can never match one, so
 * adding these keys would compile rules that read as protection and match
 * nothing. What a connected app must never be allowed to do is a real question
 * and it belongs to catalog ADMISSION — a capability that is not offered cannot
 * be executed by any posture — not to a path-shaped blocklist.
 */
const CAPABILITY_EXECUTION_KEYS = ['capability.execute'] as const;

/**
 * Reaching the network. Its own class again, and for a stronger version of the
 * same argument: a command at least STARTS somewhere a folder grant named, so
 * the grant contributes one real bound. A fetch has no path at all — there is
 * nothing for `<grant>/**` to be about, and no posture written about files has
 * any opinion on whether the agent may tell a third party the user is looking.
 *
 * `full-access` admits it, reading the product's own words the same way the
 * execution keys do: the setting says "works without asking". A tier that
 * excluded fetches would put a card in front of every page for a user who has
 * explicitly asked for none.
 *
 * Kept OUT of {@link compileHardlineBlocklist} deliberately. The hardline is a
 * list of absolute filesystem patterns; adding this key to it would compile
 * rules like `deny web.fetch /app-data/**`, which match no origin and would
 * read to the next person as protection that does not exist.
 */
const NETWORK_KEYS = ['web.fetch'] as const;

/**
 * Every key the two blanket-allow surfaces broaden: the `full-access` SETTINGS
 * TIER and the `full-access` POSTURE. Named once because those two surfaces
 * must agree — a key broadened by one and not the other is allowed or asked
 * depending on which control the user happened to use, which is unexplainable.
 *
 * Assembled here rather than spelled out at both call sites because that is
 * exactly how it went wrong: three key classes have now landed in quick
 * succession (files, commands, capabilities, network) and each arrived as a
 * separate `[...A, ...B]` literal that had to be edited in two places. This is
 * the one place a fifth class gets added.
 *
 * Deliberately NOT the list the hardline blocklist iterates. That list is
 * absolute PATH patterns, so it covers only the keys whose target is a path;
 * see {@link compileHardlineBlocklist}.
 */
/** Generation spends quota the way an app call does; full-access broadens it the same way. */
const MEDIA_GENERATION_KEYS = ['media.generate'] as const;

/**
 * Running agent code (L3-1). Available ONLY under Full access: the default is a
 * stated DENY, not an ask, because a script is not a single command a person can
 * read on a card — it is a program with subprocesses — and the product's copy
 * for Full access ("works without asking") is the only consent that covers it.
 * Both Full-access surfaces broaden it. Kept out of the path-shaped hardline
 * blocklist: the target is a capability, and a path rule would match nothing.
 * Separately, the tools are not even offered until C3's RUNNER_ENABLED (L3-5).
 */
const CODE_KEYS = ['code.run', 'code.publish'] as const;

const BROADENABLE_KEYS = [
  ...DESTRUCTIVE_KEYS,
  ...EXECUTION_KEYS,
  ...CAPABILITY_EXECUTION_KEYS,
  ...NETWORK_KEYS,
  ...MEDIA_GENERATION_KEYS,
  ...CODE_KEYS,
] as const;

/** Category → permission key for a standing approval grant. */
const CATEGORY_PERMISSION: Readonly<Record<string, string>> = {
  file_write: 'fs.write',
  file_edit: 'fs.edit',
  file_read: 'fs.read',
};

/**
 * The id of a rule NO durable row produced: the built-in defaults, a settings
 * tier's blanket broadening, a posture's blanket broadening.
 *
 * These are real rules that really decide calls, so they need real identity —
 * but there is nothing in SQLite to point at, because the policy is this file.
 * The id is therefore derived from what the rule IS (its origin and its
 * permission key) rather than from where it sits, which is the property that
 * matters: inserting a rule above one of these must not renumber it. `builtin:`
 * marks it as compiler-authored so a reader (and the effective-access
 * projection) can tell at a glance that no row will be found for it, and the
 * namespace can never collide with a product id, which is a generated
 * `<entity>-<uuid>`.
 */
function builtinRuleId(origin: 'defaults' | 'tier' | 'posture', qualifier: string): string {
  return `builtin:${origin}:${qualifier}`;
}

/**
 * The id of a per-tool connected-app rule (D-A10).
 *
 * Unlike a grant or an agent key this one has NO single durable row behind it:
 * `listAgentToolDecisions` collapses a connection, the agent's bucket key, an
 * optional per-tool override and the cached catalog into one decision, and the
 * override row that would carry an id is exactly the part that is often absent
 * (an inherited bucket decision has no `agent_tool_policies` row at all). So the
 * identity is keyed on the thing that IS durable and IS what the user set policy
 * on — the vendor's tool slug — which is stable across catalog re-syncs and
 * across the cap in {@link admittedCapabilityDecisions} reshuffling which rules
 * make the cut.
 */
function capabilityRuleId(toolSlug: string, argScope: string | null): string {
  return argScope === null
    ? `tool:composio:${toolSlug}`
    : `tool:composio:${toolSlug}${CAPABILITY_SCOPE_SEPARATOR}${argScope}`;
}

/** The scope on a decision row, normalized: an empty string is "no scope". */
function argScopeOf(decision: CapabilityToolDecisionRow): string | null {
  const scope = decision.argScope ?? null;
  return scope === null || scope.length === 0 ? null : scope;
}

/**
 * Append the folder-subtree wildcard to a canonical grant path. The S2 matcher
 * treats `**` as crossing `/`, so `<path>/**` matches `<path>/a/b` but a bare
 * `<path>*` would ALSO match a sibling like `<path>Evil`. Always compile to the
 * slash-anchored `<path>/**` form (and the folder itself, exactly) so a grant
 * cannot leak onto a sibling directory. `~/Design` → `~/Design/**`, never
 * `~/Design*`.
 */
export function grantSubtreePattern(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  return `${trimmed}/**`;
}

/**
 * Compile the durable rows for one agent into the runtime-ready ruleset. Pure:
 * no I/O, no mutation of inputs.
 */
export function compileRulesetForAgent(input: CompileRulesetInput): CompiledRuleset {
  const defaults = compileDefaultsLayer(input.permissionTier);
  const posture = compilePostureLayer(input.posture, input.folderGrants);
  const card = compileCardLayer(
    input.agentKeys,
    input.folderGrants,
    input.capabilityToolDecisions ?? [],
    // The STRICTEST posture keeps its promise against the card layer too.
    //
    // `ask-before-changes` reads "Every file change asks first", and the posture
    // layer says exactly that — but the card layer runs after it and last match
    // wins, so a writable folder grant re-allowed `fs.write` inside that folder
    // and CREATING a file raised no card at all. Editing one still did, because
    // an existing target reclassifies to `fs.overwrite`, which the card layer
    // never allows. So the strictest posture was quietly weaker than its own
    // copy, and weaker in the direction nobody would test (drive 2026-08-14,
    // D-12). Under this posture the grant still admits READS; a write is a
    // change, and a change asks.
    input.posture === 'ask-before-changes'
  );
  const session = compileSessionLayer(input.approvalGrants);

  const layers: RulesetLayer[] = [
    { layer: 'defaults', rules: defaults },
    { layer: 'posture', rules: posture },
    { layer: 'card', rules: card },
    { layer: 'session', rules: session },
  ];

  return {
    agentId: input.agentId,
    layers,
    hardlineBlocklist: compileHardlineBlocklist(input.hardlineWritePatterns),
  };
}

/**
 * Built-in defaults plus the settings tier's contribution. `fs.read` allows by
 * default (reads are low-risk); `doom_loop` asks; `auto-review` leaves writes to
 * ask (posture governs), and `full-access` tier adds a broad write allow that a
 * hardline deny still overrides.
 */
function compileDefaultsLayer(tier: PermissionTier): PermissionRule[] {
  const rules: PermissionRule[] = [
    {
      id: builtinRuleId('defaults', 'fs.read'),
      permission: 'fs.read',
      pattern: '**',
      action: 'allow',
    },
    {
      id: builtinRuleId('defaults', 'doom_loop'),
      permission: 'doom_loop',
      pattern: '**',
      action: 'ask',
    },
    // Stated, not inherited. An unmatched key already falls through to the
    // evaluator's `ask` default, so this rule changes no behaviour today — it
    // exists so the policy is legible in the compiled ruleset and so a future
    // change to that default cannot quietly turn commands into allow.
    {
      id: builtinRuleId('defaults', 'shell.run'),
      permission: 'shell.run',
      pattern: '**',
      action: 'ask',
    },
    // Agent code runs only under Full access (see CODE_KEYS): outside it the
    // compiler refuses rather than asks. Either Full-access surface appends the
    // allow below this rule, and the last match wins.
    ...CODE_KEYS.map(
      (key): PermissionRule => ({
        id: builtinRuleId('defaults', key),
        permission: key,
        pattern: '**',
        action: 'deny',
      })
    ),
    // Starting another durable run consumes model quota and may later reach
    // ordinary approval-gated effects. It therefore asks explicitly even
    // though the child remains narrowed to this agent's existing authority.
    {
      id: builtinRuleId('defaults', 'runtime.delegate'),
      permission: 'runtime.delegate',
      pattern: '**',
      action: 'ask',
    },
    // An agent's own routines, on delegation's reasoning stretched over time:
    // creating one enrolls FUTURE unattended runs indefinitely; editing one
    // rewrites what those runs will do or when; and pausing or deleting one
    // changes a standing arrangement the user may rely on — so all four
    // mutations ask. Reading the agent's own list reaches nothing and
    // changes nothing, so it allows, exactly as `capability.search` does. Like
    // `runtime.delegate` and unlike commands/apps/fetches, the mutating keys
    // are deliberately NOT in {@link BROADENABLE_KEYS}: the full-access tier's
    // sentence is about the agent doing its current work without asking, not
    // about enrolling future work nobody will be watching.
    {
      id: builtinRuleId('defaults', 'schedule.create'),
      permission: 'schedule.create',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'schedule.delete'),
      permission: 'schedule.delete',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'schedule.list'),
      permission: 'schedule.list',
      pattern: '**',
      action: 'allow',
    },
    {
      id: builtinRuleId('defaults', 'schedule.set_enabled'),
      permission: 'schedule.set_enabled',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'schedule.update'),
      permission: 'schedule.update',
      pattern: '**',
      action: 'ask',
    },
    // Reaching a connected app asks; reading the locally-held catalog of what
    // the user already connected does not. The search reaches nothing, changes
    // nothing and discloses nothing they have not already set up, so gating it
    // would put a card in front of "what can you do?" — and both are stated
    // rather than left to the evaluator's fallthrough so the policy is legible
    // in the compiled ruleset.
    {
      id: builtinRuleId('defaults', 'capability.execute'),
      permission: 'capability.execute',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'capability.search'),
      permission: 'capability.search',
      pattern: '**',
      action: 'allow',
    },
    // Stated for the same reason.
    {
      id: builtinRuleId('defaults', 'web.fetch'),
      permission: 'web.fetch',
      pattern: '**',
      action: 'ask',
    },
    // Stated for the same reason: generation spends quota against the user's
    // own media providers, so it asks — and says so here rather than riding
    // the evaluator's fallthrough (deep-review S3).
    {
      id: builtinRuleId('defaults', 'media.generate'),
      permission: 'media.generate',
      pattern: '**',
      action: 'ask',
    },
    // Messaging another agent in THIS workspace allows — the one non-filesystem
    // key that does, and the exception is argued rather than assumed (D-A5).
    // The three keys above all leave the machine: a program can do anything the
    // user can, an app call reaches a third party under the user's own
    // credentials, and a fetch tells a stranger the user is looking. A message
    // to a peer leaves nothing and confers nothing: the recipient is an agent
    // the user created and scoped, and every step it then takes is judged
    // against ITS own posture, rules and folder grants at the moment it takes
    // them. Asking here would put a card in front of "tell Ops about this" while
    // changing nothing about what Ops may do — consent fatigue bought for no
    // authority.
    //
    // Stated rather than left to the evaluator's fallthrough, which would make
    // it `ask`. A rule the user can see is also a rule the user can override:
    // a `deny a2a.message **` in a later layer wins, which is the whole reason
    // the tool carries gate metadata instead of being registered ungated.
    {
      id: builtinRuleId('defaults', 'a2a.message'),
      permission: 'a2a.message',
      pattern: '**',
      action: 'allow',
    },
    // Asking the USER a question allows, on reasoning even stronger than
    // `a2a.message` above: the tool renders a card in the user's own thread and
    // ends the turn — it reaches nothing, changes nothing and spends nothing,
    // and the person it "reaches" is the one who would be shown the approval
    // card. Gating it would put a consent question in front of a question.
    // Stated rather than left to the evaluator's `ask` fallthrough so the
    // policy is legible in the compiled ruleset and a user's `deny`/`ask` rule
    // aimed at `user.ask` overrides it like any other.
    {
      id: builtinRuleId('defaults', 'user.ask'),
      permission: 'user.ask',
      pattern: '**',
      action: 'allow',
    },
    // Notifying the USER allows — the `a2a.message` exception, one step
    // stronger. A ping starts no run, spends no quota, and leaves the machine
    // not at all: it is a local OS banner whose body is length-capped tool-side
    // and whose title main stamps from the agent's own roster name. Its whole
    // purpose is that a watcher which found something CAN say so while the user
    // is elsewhere; a card in front of "tell me" would defeat exactly that. The
    // anti-spam bound is the tool's per-run cap, not a card.
    //
    // Stated rather than left to the evaluator's fallthrough for the reason
    // every rule above is: a rule the user can see is a rule the user can
    // override — a `deny notify.user **` in a later layer wins.
    {
      id: builtinRuleId('defaults', 'notify.user'),
      permission: 'notify.user',
      pattern: '**',
      action: 'allow',
    },
  ];
  if (tier === 'full-access') {
    for (const key of BROADENABLE_KEYS) {
      rules.push({
        id: builtinRuleId('tier', `full-access:${key}`),
        permission: key,
        pattern: '**',
        action: 'allow',
      });
    }
  }
  return rules;
}

/**
 * Posture layer. `ask-before-changes` → every write asks. `approve-in-granted` →
 * CREATES allow inside a granted folder; an overwrite of an existing file is not
 * covered and falls through to the evaluator's ask default. `full-access` →
 * everything allows (still under the hardline blocklist).
 */
function compilePostureLayer(
  posture: ApprovalPosture,
  folderGrants: readonly FolderGrantRow[]
): PermissionRule[] {
  const rules: PermissionRule[] = [];
  if (posture === 'ask-before-changes') {
    for (const key of DESTRUCTIVE_KEYS) {
      rules.push({
        id: builtinRuleId('posture', `ask-before-changes:${key}`),
        permission: key,
        pattern: '**',
        action: 'ask',
      });
    }
    return rules;
  }
  if (posture === 'approve-in-granted') {
    for (const grant of folderGrants) {
      if (!grant.write) continue;
      const pattern = grantSubtreePattern(grant.path);
      // The GRANT decided this rule, not the posture — the posture only chose to
      // read it — so the verdict names the grant the user can revoke.
      for (const key of WRITE_KEYS) {
        rules.push({ id: grant.id, permission: key, pattern, action: 'allow' });
      }
    }
    return rules;
  }
  // full-access
  for (const key of BROADENABLE_KEYS) {
    rules.push({
      id: builtinRuleId('posture', `full-access:${key}`),
      permission: key,
      pattern: '**',
      action: 'allow',
    });
  }
  return rules;
}

/**
 * Card layer: Regime A agent-key capabilities and Regime B folder-grant path
 * rules. Folder grants add read/write allow rules scoped to `<grant>/**`; a
 * read-only grant contributes only the read rule. The card layer is evaluated
 * AFTER posture (last match wins), so these rules are what actually admit a
 * write inside a granted folder on the two permissive postures — which is why
 * they must stay limited to {@link WRITE_KEYS}: a folder grant is consent to put
 * files there, not consent to destroy the ones already present. Under
 * `ask-before-changes` the write rules are withheld entirely
 * (`writesAlwaysAsk`), because that posture's whole claim is that a change asks
 * first and a rule emitted here would silently outrank it. Agent keys are
 * connection capabilities, not filesystem paths, so they are namespaced
 * `conn.<connectionId>` and matched against a connection target — no fs tool
 * uses them in W3, but the mapping keeps the card layer complete and
 * future-proof.
 */
function compileCardLayer(
  agentKeys: readonly AgentKeyRow[],
  folderGrants: readonly FolderGrantRow[],
  capabilityToolDecisions: readonly CapabilityToolDecisionRow[],
  writesAlwaysAsk: boolean
): PermissionRule[] {
  const rules: PermissionRule[] = [];
  for (const grant of folderGrants) {
    const pattern = grantSubtreePattern(grant.path);
    if (grant.read) rules.push({ id: grant.id, permission: 'fs.read', pattern, action: 'allow' });
    if (grant.write && !writesAlwaysAsk) {
      for (const key of WRITE_KEYS) {
        rules.push({ id: grant.id, permission: key, pattern, action: 'allow' });
      }
    }
  }
  for (const key of agentKeys) {
    const target = `conn.${key.connectionId}`;
    pushCapability(rules, key.id, 'app.read', target, key.readCapability);
    pushCapability(
      rules,
      key.id,
      'app.write',
      target,
      key.readOnlyMode ? 'block' : key.writeCapability
    );
    pushCapability(
      rules,
      key.id,
      'app.send',
      target,
      key.readOnlyMode ? 'block' : key.sendCapability
    );
    pushCapability(
      rules,
      key.id,
      'app.delete',
      target,
      key.readOnlyMode ? 'block' : key.deleteCapability
    );
  }
  for (const decision of admittedCapabilityDecisions(capabilityToolDecisions)) {
    const base = composioCapabilityTarget(decision.toolSlug);
    const scope = argScopeOf(decision);
    if (scope !== null) {
      rules.push({
        id: capabilityRuleId(decision.toolSlug, scope),
        permission: 'capability.execute',
        pattern: `${base}${CAPABILITY_SCOPE_SEPARATOR}${scope}`,
        action: decision.mode,
      });
      continue;
    }
    // A whole-tool decision compiles to TWO rules, and the second is not
    // belt-and-braces. Since A2 a call carrying a scopeable argument is judged
    // at `capability:composio/<SLUG>#to=alice@acme.com`, which the bare pattern
    // does not match — so a tool decision that emitted only the bare rule would
    // silently stop governing exactly the outbound calls it was set for, and a
    // `deny` the user chose would fall through to `ask`. The companion covers
    // the tool AT ANY SCOPE; a narrower scoped rule beside it outranks it under
    // specificity, which is the whole point of the pair.
    for (const pattern of [base, `${base}${CAPABILITY_ANY_SCOPE_SUFFIX}`]) {
      rules.push({
        id: capabilityRuleId(decision.toolSlug, null),
        permission: 'capability.execute',
        pattern,
        action: decision.mode,
      });
    }
  }
  return rules;
}

/**
 * The decisions that fit under {@link CAPABILITY_RULE_LIMIT}, chosen STRICTEST
 * FIRST.
 *
 * A decision that does not make the cut is not "left at its default" — it is
 * matched by no rule, so it falls through to the evaluator's stated
 * `capability.execute ** ask`. Taking the first N in slug order therefore turns
 * a `deny` the user set into a card they can click through, which is precisely
 * the failure the target-string comment above this function exists to prevent,
 * arrived at from the other side. Ordering by strictness means the rules that
 * are dropped are the ones whose absence changes nothing (`ask`) or opens
 * nothing (`allow` → falls back to `ask`, a narrowing).
 *
 * The slug tiebreak keeps the result deterministic, so two compiles of the same
 * rows produce the same ruleset.
 */
function admittedCapabilityDecisions(
  decisions: readonly CapabilityToolDecisionRow[]
): readonly CapabilityToolDecisionRow[] {
  if (decisions.length <= CAPABILITY_RULE_LIMIT) return decisions;
  const strictness: Record<CapabilityToolDecisionRow['mode'], number> = {
    deny: 0,
    ask: 1,
    allow: 2,
  };
  return [...decisions]
    .sort((left, right) => {
      const byMode = strictness[left.mode] - strictness[right.mode];
      if (byMode !== 0) return byMode;
      if (left.toolSlug !== right.toolSlug) return left.toolSlug < right.toolSlug ? -1 : 1;
      // Scoped rows sort beside their tool, deterministically: two decisions for
      // one slug differ only in the scope, and leaving that unordered would let
      // two compiles of the same rows admit different rules at the cap.
      const leftScope = argScopeOf(left) ?? '';
      const rightScope = argScopeOf(right) ?? '';
      if (leftScope === rightScope) return 0;
      return leftScope < rightScope ? -1 : 1;
    })
    .slice(0, CAPABILITY_RULE_LIMIT);
}

/**
 * The target one Composio tool is judged under: `capability:composio/<SLUG>`.
 *
 * Spelled here, and matching agent-core's `capabilityTarget('composio', slug)`
 * exactly, because the two halves must agree character for character — the tool
 * stamps this string on the call and the compiler stamps it on the rule, and a
 * divergence would not fail any type: it would silently match nothing, and a
 * capability matched by no rule falls through to the evaluator's `ask` default.
 * A `deny` the user set would become a card they could click through.
 */
export function composioCapabilityTarget(toolSlug: string): string {
  return `capability:composio/${toolSlug}`;
}

/**
 * Ceiling on compiled capability rules. The evaluator re-parses the WHOLE
 * ruleset on every gated call, so an unbounded catalog would put a cost on every
 * fs write that has nothing to do with connected apps. The cap matches the
 * protocol's own `APP_LIMITS.tools`; a catalog past it is already past what the
 * Apps screen can render.
 */
const CAPABILITY_RULE_LIMIT = 2_000;

/** Map a capability action onto a permission rule (`block` → deny). */
function pushCapability(
  rules: PermissionRule[],
  ruleId: string,
  permission: string,
  target: string,
  capability: 'allow' | 'ask' | 'block'
): void {
  const action = capability === 'block' ? 'deny' : capability;
  rules.push({ id: ruleId, permission, pattern: target, action });
}

/**
 * Session layer: non-expired standing grants become allow rules. An expired or
 * soft-revoked grant (non-null `expiresAt` in the past) is excluded by the
 * caller's query; this function additionally excludes any grant carrying a
 * non-null `expiresAt` defensively. A grant with an unknown category (e.g. the
 * reserved `shell_command`) contributes no fs rule.
 */
function compileSessionLayer(approvalGrants: readonly ApprovalGrantRow[]): PermissionRule[] {
  const rules: PermissionRule[] = [];
  for (const grant of approvalGrants) {
    if (grant.expiresAt !== null) continue;
    const permission = CATEGORY_PERMISSION[grant.permissionKey] ?? grant.permissionKey;
    rules.push({ id: grant.id, permission, pattern: grant.pattern, action: 'allow' });
  }
  return rules;
}

/**
 * The unconditional deny blocklist (hermes tier 1). Writes and edits to the
 * supplied protected patterns can never be allowed by any layer. Reads are NOT
 * hardlined — the design blocks destructive access, not inspection.
 *
 * These rules carry NO durable id, and that is the honest shape rather than an
 * omission: the patterns come from the host composition (the app's own data dir,
 * the OS system roots), no row in any table decides them, and a user cannot
 * revoke one. The evaluator reports the `'hardline'` sentinel for any match here
 * by construction, so an id would be invented identity nothing would ever read.
 */
function compileHardlineBlocklist(hardlineWritePatterns: readonly string[]): HardlineRule[] {
  const rules: HardlineRule[] = [];
  for (const pattern of hardlineWritePatterns) {
    for (const key of [...DESTRUCTIVE_KEYS, ...EXECUTION_KEYS]) {
      rules.push({ permission: key, pattern, action: 'deny' });
    }
  }
  return rules;
}
