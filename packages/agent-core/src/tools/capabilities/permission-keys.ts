// The permission keys a capability call is judged under, and the target shape
// that addresses one.
//
// THE QUESTION THIS FILE ANSWERS: what permission key does a capability nobody
// has ever seen get?
//
// `shell.run` set the precedent one step earlier. `fs.list` and `fs.search`
// reused `fs.read`'s key because they cross the same path boundary and disclose
// strictly less; `shell.run` got its own because a folder grant is a statement
// about PATHS and a running program is not reached through a path check. A
// capability is the same argument with nothing left over — it has no path at
// all — so it gets its own key, matched by no folder-grant rule and by no
// posture short of the user's own blanket consent.
//
// TWO KEYS, NOT ONE. Searching the catalog and executing against it are
// different acts and must be separately governable:
//
//   `capability.search`  reads a locally-held list of what the user already
//                        connected. It reaches nothing, changes nothing, and
//                        discloses nothing the user has not already set up.
//                        Gating it would put an approval card in front of "what
//                        can you do?", which manufactures exactly the consent
//                        fatigue the approval system exists to prevent.
//   `capability.execute` hands a request to an outside service under the user's
//                        own connection. Nothing here can bound what happens on
//                        the other side, so the answer is to ask.
//
// ONE EXECUTE KEY, NOT ONE PER EFFECT CLASS. `fs.overwrite` exists because DISK
// can be asked whether a write destroys bytes, and the answer is ground truth
// the tool input cannot lie about (F-10/F-11). There is no equivalent here: the
// only thing that says whether a capability reads or writes is the connected
// app's own annotation, and a key derived from that would let the untrusted
// party choose its own permission — an app that wanted no card would simply
// declare itself a read. The declared effect is therefore carried to the model
// as a claim and never touches the key or the risk.

/** Permission keys the ruleset evaluates capability calls under. */
export type CapabilityPermissionKey = 'capability.search' | 'capability.execute';

/** Reading the locally-held catalog of what the user has connected. */
export const CAPABILITY_SEARCH_PERMISSION_KEY: CapabilityPermissionKey = 'capability.search';

/** Handing a request to a connected app. */
export const CAPABILITY_EXECUTE_PERMISSION_KEY: CapabilityPermissionKey = 'capability.execute';

/**
 * The prefix every capability target carries.
 *
 * It exists to make one property STRUCTURAL rather than a matter of policy: a
 * folder-grant pattern is an absolute path ending in `/**`, and no such pattern
 * can ever match a string that does not start with `/`. A grant therefore
 * cannot leak onto a capability however the ruleset compiler is later changed,
 * which is a stronger guarantee than a compiler rule someone has to remember.
 */
export const CAPABILITY_TARGET_PREFIX = 'capability:';

/**
 * The permission target for one capability: `capability:<source>/<capability>`.
 *
 * The key names the ACT and the target names the THING, exactly as `fs.write`
 * plus a path does — so a rule can be scoped to one connected app
 * (`capability:linear/**`) or to one capability, at whichever granularity a
 * person can actually hold an opinion about.
 */
export function capabilityTarget(sourceId: string, capabilityId: string): string {
  return `${CAPABILITY_TARGET_PREFIX}${sourceId}/${capabilityId}`;
}
