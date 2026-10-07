// The permission key `message_agent` is judged under, and the target shape that
// addresses one recipient.
//
// WHY ITS OWN KEY. The same argument the capability facade and `web.fetch` each
// made, one axis further out. A folder grant is consent about PATHS; a command
// at least starts inside one; a capability names a connected app; a message to
// another agent names neither a path, a program, nor an outside service. There
// is nothing for `<grant>/**` to be about, so the key is matched by no
// folder-grant rule and is its own class in the compiler.
//
// WHY IT IS ALLOW BY DEFAULT — the one place this slice differs from every
// other non-filesystem tool, and the difference is deliberate (D-A5). `shell.run`,
// `capability.execute` and `web.fetch` all leave the workspace: a program can do
// anything the user can, an app call reaches a third party under the user's own
// credentials, and a fetch tells a stranger the user is looking. A message to
// another agent in THIS workspace leaves nothing: it reaches an agent the user
// created, configured and pointed at their own folders, and everything the
// recipient then DOES is gated by the recipient's own posture, rules and folder
// grants at the moment it acts. Gating the message as well would put a card in
// front of "tell Ops about this" while changing nothing about what Ops may do —
// consent fatigue bought for no authority.
//
// WHAT ALLOW-BY-DEFAULT IS NOT. It is not ungated. The tool carries gate
// metadata and is built into the SAME classification set every other tool is, so
// the key appears in the compiled ruleset and a `deny` or `ask` rule aimed at it
// takes effect exactly like any other. The invariant this protects is the one
// stated at `buildLocalToolSet`: a tool a run can execute but the classification
// set omits passes through the permission layer completely ungated, which is the
// quietest possible way to ship an unguarded capability. Allow-by-default is a
// DEFAULT the user can move; absent-from-the-set is a hole they cannot.

/** The permission key an agent-to-agent message is judged under. */
export type A2APermissionKey = 'a2a.message';

/** The one key in {@link A2APermissionKey}, as a value. */
export const A2A_MESSAGE_PERMISSION_KEY: A2APermissionKey = 'a2a.message';

/** The tool id the model calls and every registration site keys on. */
export const MESSAGE_AGENT_TOOL_NAME = 'message_agent';

/**
 * The prefix every A2A permission target carries.
 *
 * Structural, for the reason `capability:` is: a folder-grant pattern is an
 * absolute path ending in `/**`, and no such pattern can ever match a string
 * that does not start with `/`. A folder grant therefore cannot leak onto an
 * agent recipient however the ruleset compiler is later changed.
 */
export const A2A_TARGET_PREFIX = 'agent:';

/**
 * The permission target for one recipient: `agent:<what the sender wrote>`.
 *
 * HONEST ABOUT ITS LIMIT. The gate authors a call's target from tool INPUT
 * alone — `summarize` is pure and reaches no database — and the input names the
 * recipient the way the model spelled it, which may be a roster name
 * (`agent:Ops`) or an id (`agent:agent-ops-1`). A rule scoped to one spelling
 * therefore misses the other, so a rule that must hold writes the pattern `**`
 * (all recipients) and a per-recipient rule is best-effort. Resolving the
 * spelling here would need the roster, and a gate seam that reads SQLite to
 * decide a target is a much worse trade than a documented bound.
 */
export function agentMessageTarget(toAgent: string): string {
  return `${A2A_TARGET_PREFIX}${toAgent.trim()}`;
}

/**
 * The key reading a registered artifact version is judged under (L5-5
 * `read_handover`; L5-6's `inspect_output` shares it).
 *
 * ALLOW BY DEFAULT, on `a2a.message`'s reasoning turned around: reading a
 * version someone handed THIS agent reaches only bytes the producer already
 * chose to share with it, through a grant C2 checks on every read. It writes
 * nothing, reaches no folder and leaves the machine not at all. A card in front
 * of "open the file Tally just sent you" would be consent fatigue bought for no
 * authority, and a `deny artifact.read **` rule still wins like any other.
 */
export type ArtifactPermissionKey = 'artifact.read';

/** The one key in {@link ArtifactPermissionKey}, as a value. */
export const ARTIFACT_READ_PERMISSION_KEY: ArtifactPermissionKey = 'artifact.read';

/** The tool id a recipient calls to read a version handed over to it. */
export const READ_HANDOVER_TOOL_NAME = 'read_handover';

/** The permission target for one exact version: `artifact:<id>@<version>`. */
export function artifactVersionTarget(artifactId: string, version: number): string {
  return `artifact:${artifactId}@${version}`;
}
