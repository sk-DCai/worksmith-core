// The permission keys the fs tools are judged under. Kept in their own module
// because BOTH the tool factories and the summary authors need them, and the
// summaries are what decide the destructive variant.
//
// `fs.overwrite` is NOT a fourth tool. It is the key a `fs.write`/`fs.edit` call
// carries when disk says the target ALREADY EXISTS: replacing a file destroys
// bytes the user may not be able to get back, which is a materially different
// act from creating one and must be governable on its own (E2E finding F-10 —
// a writable folder grant covered create and destroy at one risk level, so an
// overwrite inside a grant raised no card at all).

/** Permission keys the ruleset evaluates fs calls under. */
export type FsPermissionKey = 'fs.read' | 'fs.write' | 'fs.edit' | 'fs.overwrite';

/** The key a write/edit over an EXISTING file is judged under. */
export const FS_OVERWRITE_PERMISSION_KEY = 'fs.overwrite' as const;

/**
 * The fs families whose every tool resolves its target INSIDE a folder grant
 * before doing anything else, and answers `out_of_grant` when it cannot
 * (`fs-tools.ts`: `port.resolveWithinGrant(...) === null → OUT_OF_GRANT`).
 *
 * The contract, stated once, for readers that need to know what the fs tools do
 * outside a grant WITHOUT re-deriving the preflight. There is one today: the
 * effective-access read model, whose unscoped "Anywhere else" row otherwise
 * reports the compiled ruleset's verdict for a place no fs call can reach —
 * "Writes to: anywhere else" on an agent that cannot open a file outside its
 * grants. A projection that overstates access is worse than one that omits it.
 *
 * It is a constant rather than a function because it does not depend on
 * anything: the preflight runs for EVERY fs call, on every one of these keys,
 * whatever the ruleset says. `fs-tools.test.ts` pins the list against the tools
 * themselves, so a family that stops preflighting fails there rather than
 * quietly widening what a permissions surface promises.
 */
export const FS_GRANT_GATED_PERMISSION_KEYS: readonly FsPermissionKey[] = [
  'fs.read',
  'fs.write',
  'fs.edit',
  FS_OVERWRITE_PERMISSION_KEY,
];

/**
 * What the gate learned about the target from the real filesystem, passed into
 * the summary author so the card's wording and the call's permission key both
 * reflect disk truth rather than tool input alone.
 *
 * `targetExists` is deliberately optional and NOT defaulted: `undefined` means
 * "not probed", which reproduces the pre-probe wording. Callers that can probe
 * MUST fail closed (treat an unreadable stat as existing) — see
 * `apps/desktop/src/agent/permissions/fs-target-probe.ts`.
 */
export interface FsTargetFacts {
  /** True when the target already exists on disk as a regular file. */
  readonly targetExists?: boolean;
}
