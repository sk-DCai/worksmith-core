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
