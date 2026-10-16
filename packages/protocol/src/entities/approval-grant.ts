import { z } from 'zod';
import { jsonObjectSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema } from './common.js';
import { approvalGrantCategorySchema } from './ruleset.js';

/** The durable audience of one remembered approval. */
export const approvalGrantScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent') }).strict(),
  z.object({ kind: z.literal('chat'), chatScopeId: idSchema }).strict(),
  z.object({ kind: z.literal('task'), runtimeRunId: idSchema }).strict(),
]);
export type ApprovalGrantScope = z.infer<typeof approvalGrantScopeSchema>;

/**
 * A standing remembered grant (W3 §D6 / L6 E7). Created only from a resolved
 * approval whose mode was `always` or `chat`, idempotent by `sourceApprovalId`.
 * On compile a non-expired grant becomes a session-layer allow rule
 * (`approvalGrantCategorySchema`→permission), so in-run "Always allow" and
 * settings toggles share one store.
 *
 * `commandFamily` is null in W3 (the shell family is deferred, D5) and reserved
 * for future `<family>.<subfamily>` scoping. `constraints` is null in W3;
 * `constraints.argsExact` deep-match ranking lands in W5. Soft-revoke keeps the
 * row and sets `expiresAt` to the revocation instant for audit.
 */
export const approvalGrantSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    /** The approval this grant was minted from; one grant per approval. */
    sourceApprovalId: idSchema,
    category: approvalGrantCategorySchema,
    permissionKey: z.string().min(1).max(128),
    pattern: z.string().min(1),
    commandFamily: z.string().min(1).max(128).nullable().default(null),
    constraints: withSerializedByteCap(
      jsonObjectSchema,
      RUNTIME_LIMITS.payloadBytes,
      'Approval-grant constraints'
    )
      .nullable()
      .default(null),
    /** Missing on pre-E7 wire values; those grants retain agent-wide semantics. */
    scope: approvalGrantScopeSchema.default({ kind: 'agent' }),
    createdAt: isoTimestampSchema,
    /** Non-null once the grant has expired or was soft-revoked. */
    expiresAt: isoTimestampSchema.nullable().default(null),
  })
  .strict();
export type ApprovalGrant = z.infer<typeof approvalGrantSchema>;

/**
 * The first E7 engine deliberately supports chat persistence only for the
 * filesystem vocabulary `approval_grants` can already express. Capability
 * persistence remains the agent-wide `agent_tool_policies` path; shell, web,
 * media, peer messaging and triggers remain non-grantable. Keeping this fact
 * beside the grant entity gives main, utility and future renderers one answer.
 */
export const CHAT_SCOPED_GRANT_PERMISSION_KEYS = [
  'fs.read',
  'fs.write',
  'fs.edit',
  'fs.overwrite',
] as const;

export function chatScopedGrantExpressible(permissionKey: string | null | undefined): boolean {
  if (permissionKey === null || permissionKey === undefined) return false;
  return (CHAT_SCOPED_GRANT_PERMISSION_KEYS as readonly string[]).includes(permissionKey);
}

/**
 * Permission keys the grant vocabulary CANNOT express a standing allowance for.
 *
 * A grant is a pattern over targets, and the only target a command has is its
 * working directory — so a standing grant minted from one command card would
 * read "any allowlisted program under this folder, forever". The gate therefore
 * refuses to mint for `shell.run` (`run-gate-runtime.ts`), which is the safe
 * direction and stays until `commandFamily` above can actually be matched on by
 * the session layer and the evaluator.
 *
 * Refusing was never the defect. The defect was that the approval card kept
 * OFFERING "Always allow this" on those cards, so the button looked live and
 * then evaporated — F-11/F-59 shaped, and F-12 rated the durable version of the
 * same lie HIGH, because the user's "always" persists as a record of a consent
 * that can never take effect.
 *
 * This list is the single place that fact lives, so the gate and the renderer
 * cannot disagree and no surface has to hardcode a tool name.
 *
 * `capability.execute` — REMOVED IN W5, and the entry is worth reading in its
 * historical form because the objection was correct and was answered rather
 * than overruled. It used to read: "the grant this system can mint is a pattern
 * over the TARGET, and a capability target carries no arguments. 'Always allow
 * Linear: create issue' would therefore also mean 'with any arguments', and the
 * arguments are the whole difference between reading one issue and closing every
 * issue in a project." A2's answer is to make the target CARRY the one argument
 * that matters (`argument-scope.ts`), which turns a pattern over targets into a
 * pattern over recipients — so a remembered answer is now as narrow as the one
 * the user gave, and it persists as a scoped `agent_tool_policies` row beside
 * the Apps rail's own state rather than as a grant claiming a category that
 * describes files. A call this product cannot scope carries no scope suffix,
 * matches no scoped rule, and asks again — the old behaviour, kept for exactly
 * the case the old argument was about.
 *
 * `web.fetch` — the closest of the three to being expressible, since an origin
 * IS a clean unit of consent and "always allow docs.example.com" is a sentence
 * a user can mean. It is still not expressible today: the `category` enum above
 * has no member for a website, so the row would have to claim `folder_access`,
 * and the evaluator has no way to match a pattern against an origin. This is
 * the entry most likely to be removed, and removing it needs both of those.
 *
 * `a2a.message` — the fourth, and the only one on this list that is normally
 * ALLOWED outright (see the compiler's defaults layer): messaging a peer agent
 * inside the workspace asks nothing, so the card is reached only where a user or
 * a rule has deliberately turned it into a question. That is exactly the case
 * this list has to cover. A grant is a pattern over the target, and this tool's
 * target is the recipient AS THE MODEL SPELLED IT — a roster name on one call
 * and an id on the next — so "always allow" could mint a pattern that silently
 * fails to match the same recipient tomorrow. The `category` enum has no member
 * for an agent either, so the row would have to claim `folder_access` and record
 * consent about files that nobody gave.
 *
 * NOTE for whoever adds the fifth: the gate reads THIS list through
 * {@link standingGrantExpressible} rather than repeating the keys, so adding a
 * name here is the whole change. It was not always so — when the capability
 * facade shipped, the gate refused to mint for `capability.execute` while this
 * list still named only `shell.run`, so the renderer kept offering a button
 * that evaporated. That is the exact F-59 shape this module was created to
 * prevent, reproduced by keeping the fact in two places.
 */
export const NON_GRANTABLE_PERMISSION_KEYS: readonly string[] = [
  'shell.run',
  // L3-1 (CL-171): running agent code and publishing what it made are never
  // remembered. No durable category names "run this script" or "publish from
  // scratch", and each call is its own high-risk decision, allowed only under
  // Full access by the compiler (compile-ruleset.ts CODE_KEYS).
  'code.run',
  'code.publish',
  'web.fetch',
  'a2a.message',
  // No durable grant category describes a generation (they name files and
  // commands), so an "Always allow" here would mint a row claiming consent
  // about a folder. Same F-59 pair as the three above.
  'media.generate',
  'media.music',
  'media.edit',
  // A trigger is already the standing right: repeating, unattended app work.
  // None of the durable categories can name that right, so remembering one
  // approval as folder access would both mislabel it and fail to govern it.
  'capability.trigger',
  // Delegation starts another quota-consuming run. V1 deliberately has only a
  // per-call approval: no durable category or bounded target expresses a
  // standing right to create future child work without asking again.
  'runtime.delegate',
  // L1-4's relay tools allow by default for this chat's own task agents; a card
  // exists only where a user's rule made one, and "always" would name nothing.
  'task.status',
  'task.message',
  'task.stop',
  // Asking the user a question is normally allowed outright (the compiler's
  // defaults layer), so a card exists only where a rule turned it into one —
  // and no durable category names "a question in the thread", so an "Always
  // allow" would mint a row claiming consent about folders. Same F-59 pair as
  // `a2a.message` above.
  'user.ask',
  // An agent managing its own routines is delegation's argument over time: a
  // create enrolls unattended future runs, and no durable category can name
  // that right — a minted row would claim folder consent nobody gave. The
  // read-only list key is included too, on `a2a.message`'s reasoning: it only
  // ever asks where a rule deliberately made it a question, which is exactly
  // the case this list has to cover.
  'schedule.create',
  'schedule.delete',
  'schedule.list',
  'schedule.set_enabled',
  'schedule.update',
  // A user notification is `a2a.message`'s shape turned inward: allowed
  // outright by default, so a card exists only where a rule made one — and no
  // durable category describes "may show me a banner". An "Always allow" here
  // would mint a row claiming consent about a folder.
  'notify.user',
  // Reading an attached skill (L2-3): allowed outright by default, and no
  // durable category describes it, so the same F-59 pair applies.
  'skill.read',
  // Staging an attached, verified script is bounded to this job's scratch;
  // no standing grant category describes that side effect or its task identity.
  'skill.stage',
  // Reading a version handed over to this agent (L5-5) is allowed outright by
  // default, so a card exists only where a rule made one; no durable category
  // names "one exact version another agent shared", so a minted row would claim
  // folder consent nobody gave. Same F-59 pair as `a2a.message` above.
  'artifact.read',
  // L7-5: an agent renaming or re-instructing itself is decided per call; no
  // durable category describes "may change its own profile", so a minted row
  // would claim folder consent nobody gave.
  'agent.configure',
  // CL-577: rewriting its own instructions asks every time, Full access included.
  'agent.configure.persona',
];

/**
 * Whether "Always allow this" can mint anything for this permission key.
 *
 * An ABSENT key answers true: `permissionKey` is additive-optional on
 * `approvalRequestSchema` for W1 back-compat, and a missing key must not
 * silently withdraw an affordance that works.
 */
export function standingGrantExpressible(permissionKey: string | null | undefined): boolean {
  if (permissionKey === null || permissionKey === undefined) return true;
  return !NON_GRANTABLE_PERMISSION_KEYS.includes(permissionKey);
}
