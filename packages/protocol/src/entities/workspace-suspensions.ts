import { z } from 'zod';
import { isoTimestampSchema } from './common.js';

/**
 * The workspace-wide stop, as a SET of reasons (implementation plan §3.2-1 as
 * amended in §10.2-3, §7 W0b item 6).
 *
 * WHY A SET AND NOT AN ENUM. The second review's catch, sharpened in the third
 * round: one enum slot cannot hold a manual stop AND a tripped spend cap at the
 * same time, so whichever arrived second would overwrite the first — and then
 * clearing it would resume work the other reason still forbids. That is exactly
 * the collision the reasons exist to prevent. Modelled as a set, simultaneity is
 * true by construction and every clear is per-reason:
 *
 *  - `estop_manual` is removed ONLY by the user, through an explicit clear.
 *  - `spend_cap` is removed by a window roll (the liability falls back under the
 *    ceiling) or by an explicit user override.
 *  - clearing one NEVER touches the other. A window roll during a manual stop
 *    leaves the workspace stopped; lifting a manual stop while the cap is still
 *    tripped leaves it capped.
 *
 * The workspace is suspended while the set is NON-EMPTY. Suspension pauses NEW
 * work only — it never kills a run already in flight (the Hermes `estop.py`
 * semantics: "a resumable pause for NEW work only").
 *
 * This set SUPERSEDES the `workspace_settings.estop` boolean, which W0a landed
 * as the substrate's one honest switch. That column remains readable so no
 * caller breaks, but it is DERIVED-ONLY legacy: the table is authoritative.
 */
export const WORKSPACE_SUSPENSION_REASONS = ['estop_manual', 'spend_cap'] as const;

export const workspaceSuspensionReasonSchema = z.enum(WORKSPACE_SUSPENSION_REASONS);
export type WorkspaceSuspensionReason = z.infer<typeof workspaceSuspensionReasonSchema>;

/**
 * One engaged reason. `createdAt` is when the reason was FIRST engaged and is
 * never refreshed by a re-engage: "stopped since 09:04" is the fact a user needs
 * to read, and an idempotent re-trip must not quietly restart that clock.
 */
export const workspaceSuspensionSchema = z
  .object({
    reason: workspaceSuspensionReasonSchema,
    createdAt: isoTimestampSchema,
  })
  .strict();
export type WorkspaceSuspension = z.infer<typeof workspaceSuspensionSchema>;

/**
 * The whole set, as one read. `suspended` is redundant with `reasons.length > 0`
 * and is carried anyway: every consumer asks that question first, and deriving
 * it in each of them is how two surfaces end up disagreeing about whether the
 * workspace is stopped.
 */
export const workspaceSuspensionsSchema = z
  .object({
    suspended: z.boolean(),
    reasons: z.array(workspaceSuspensionSchema).max(WORKSPACE_SUSPENSION_REASONS.length),
  })
  .strict()
  .refine((state) => state.suspended === state.reasons.length > 0, {
    path: ['suspended'],
    message: 'A workspace is suspended exactly while its reason set is non-empty',
  });
export type WorkspaceSuspensions = z.infer<typeof workspaceSuspensionsSchema>;

/** Engage or clear exactly one reason. Never a whole-set write. */
export const setWorkspaceSuspensionRequestSchema = z
  .object({
    reason: workspaceSuspensionReasonSchema,
    engaged: z.boolean(),
  })
  .strict();
export type SetWorkspaceSuspensionRequest = z.infer<typeof setWorkspaceSuspensionRequestSchema>;
