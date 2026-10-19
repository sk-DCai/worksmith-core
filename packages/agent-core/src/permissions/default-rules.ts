import type { PermissionRule } from '@worksmith/protocol';

import {
  CAPABILITY_EXECUTION_KEYS,
  CODE_KEYS,
  EXECUTION_KEYS,
  MEDIA_GENERATION_KEYS,
  NETWORK_KEYS,
  SCHEDULE_CHANGE_KEYS,
} from './key-classes.js';
import { taskRelayDefaultRules } from './task-relay-defaults.js';

/** The coarse settings permission tier (from `settings`). */
export type PermissionTier = 'default' | 'auto-review' | 'full-access';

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
export const DESTRUCTIVE_KEYS = ['fs.write', 'fs.edit', 'fs.overwrite'] as const;

/**
 * Every key the two blanket-allow surfaces broaden: the `full-access` SETTINGS
 * TIER and the `full-access` POSTURE. Named once because those two surfaces
 * must agree — a key broadened by one and not the other is allowed or asked
 * depending on which control the user happened to use, which is unexplainable.
 *
 * Both broadening surfaces consume this shared list.
 *
 * Deliberately NOT the list the hardline blocklist iterates. That list is
 * absolute PATH patterns, so it covers only the keys whose target is a path;
 * see {@link compileHardlineBlocklist}.
 */
export const BROADENABLE_KEYS = [
  ...DESTRUCTIVE_KEYS,
  ...EXECUTION_KEYS,
  ...CAPABILITY_EXECUTION_KEYS,
  ...NETWORK_KEYS,
  ...MEDIA_GENERATION_KEYS,
  // A task agent acts under the same user's authority; Full access carries over.
  'runtime.delegate',
  ...CODE_KEYS,
  ...SCHEDULE_CHANGE_KEYS,
  // L7-5: under Full access an agent may rename and describe itself without a
  // card; the change still leaves a note in the conversation for the person.
  // Its instructions (`agent.configure.persona`) are NOT here: they always ask.
  'agent.configure',
] as const;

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
export function builtinRuleId(origin: 'defaults' | 'tier' | 'posture', qualifier: string): string {
  return `builtin:${origin}:${qualifier}`;
}

/**
 * Built-in defaults plus the settings tier's contribution. `fs.read` allows by
 * default (reads are low-risk); `doom_loop` asks; `auto-review` leaves writes to
 * ask (posture governs), and `full-access` tier adds a broad write allow that a
 * hardline deny still overrides.
 */
export function compileDefaultsLayer(tier: PermissionTier): PermissionRule[] {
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
    // L7-5: an agent changing its own name or description asks, showing the
    // before and after; Full access broadens it (BROADENABLE_KEYS).
    {
      id: builtinRuleId('defaults', 'agent.configure'),
      permission: 'agent.configure',
      pattern: '**',
      action: 'ask',
    },
    // CL-577: rewriting its own instructions ALWAYS asks, Full access included,
    // so an injected instruction cannot persist itself into every later run.
    // Deliberately absent from BROADENABLE_KEYS.
    {
      id: builtinRuleId('defaults', 'agent.configure.persona'),
      permission: 'agent.configure.persona',
      pattern: '**',
      action: 'ask',
    },
    // L1-4: the relay to this chat's own task agents allows (task-relay-defaults.ts).
    ...taskRelayDefaultRules(builtinRuleId),
    // An agent's own routines, on delegation's reasoning stretched over time:
    // creating one enrolls FUTURE unattended runs indefinitely; editing one
    // rewrites what those runs will do or when; and pausing or deleting one
    // changes a standing arrangement the user may rely on, so all four
    // mutations ask by default. Reading the agent's own list reaches nothing and
    // changes nothing, so it allows, exactly as `capability.search` does. Full
    // access broadens create, update and set_enabled (SCHEDULE_CHANGE_KEYS, the
    // L3-4 v1.1 matrix); a delete still asks under every posture.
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
      id: builtinRuleId('defaults', 'media.image'),
      permission: 'media.image',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'media.generate'),
      permission: 'media.generate',
      pattern: '**',
      action: 'ask',
    },
    {
      id: builtinRuleId('defaults', 'media.music'),
      permission: 'media.music',
      pattern: '**',
      action: 'ask',
    },
    // Local derived media uses only this bot's existing artifacts and creates new files.
    {
      id: builtinRuleId('defaults', 'media.edit'),
      permission: 'media.edit',
      pattern: '**',
      action: 'allow',
    },
    // Messaging another agent in THIS workspace allows (D-A5). Commands, app calls
    // and fetches leave the machine; a message to a peer leaves nothing and confers
    // nothing — the recipient is an agent the user created and scoped, and every
    // step it takes is judged against ITS own posture, rules and grants. Asking
    // would put a card in front of "tell Ops about this" for no authority. Stated
    // rather than left to the evaluator's `ask` fallthrough, so a user's
    // `deny a2a.message **` in a later layer wins — the reason the tool carries
    // gate metadata instead of being registered ungated.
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
    // Reading a skill already attached to this agent reaches nothing and changes
    // nothing (L2-3, CL-182); a user's `deny skill.read **` still wins.
    {
      id: builtinRuleId('defaults', 'skill.read'),
      permission: 'skill.read',
      pattern: '**',
      action: 'allow',
    },
    // Staging a verified attached script writes only inside this job's scratch;
    // the tool enforces attachment and runner authority before making that copy.
    {
      id: builtinRuleId('defaults', 'skill.stage'),
      permission: 'skill.stage',
      pattern: '**',
      action: 'allow',
    },
    // Reading a version handed over to THIS agent (L5-5, L5-6): C2 re-checks the
    // grant on every read; a later `deny artifact.read **` still wins.
    {
      id: builtinRuleId('defaults', 'artifact.read'),
      permission: 'artifact.read',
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
