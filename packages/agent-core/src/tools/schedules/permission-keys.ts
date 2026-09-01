// The permission keys an agent's own-routine calls are judged under, and the
// target shape that addresses one routine.
//
// WHY THEIR OWN KEYS. The same argument every non-filesystem family has made: a
// folder grant is consent about PATHS, and a routine has none — there is nothing
// for `<grant>/**` to be about, so these keys are matched by no folder-grant
// rule and no posture short of an explicit rule the user writes.
//
// FIVE KEYS, NOT ONE, because the acts differ in what they commit the user to:
//
//   `schedule.list`         reads the agent's own locally-held routines. It
//                           reaches nothing and changes nothing, so it allows by
//                           default — a card in front of "what routines do I
//                           have?" would be consent fatigue bought for nothing.
//   `schedule.create`       enrolls FUTURE model runs that fire with nobody
//                           watching, indefinitely. That is the same class of
//                           consent as `runtime.delegate` (quota spent on work
//                           the user did not just ask for), stretched over every
//                           future occurrence — so it asks by default, and like
//                           delegation it is deliberately NOT broadened by the
//                           full-access tier: that tier's sentence is about the
//                           agent doing its CURRENT work without asking, not
//                           about enrolling unattended future work.
//   `schedule.update`       rewrites what those future runs will do or when —
//                           the same consent class as create, aimed at an
//                           arrangement that already exists — so it asks by
//                           default and is likewise not broadened.
//   `schedule.set_enabled`  pauses or resumes a standing arrangement the user
//                           may be relying on; asks by default.
//   `schedule.delete`       removes one permanently; asks by default.
//
// None of the five is expressible as a standing "Always allow" grant — no
// durable grant category describes a routine, so the keys are listed in
// `NON_GRANTABLE_PERMISSION_KEYS` for the same F-59 reason `runtime.delegate`
// is: a minted row would claim consent about folders that nobody gave.

/** Permission keys the ruleset evaluates own-routine calls under. */
export type SchedulePermissionKey =
  | 'schedule.create'
  | 'schedule.delete'
  | 'schedule.list'
  | 'schedule.set_enabled'
  | 'schedule.update';

/** Enrolling a new standing routine for the calling agent. */
export const SCHEDULE_CREATE_PERMISSION_KEY: SchedulePermissionKey = 'schedule.create';

/** Permanently removing one of the calling agent's routines. */
export const SCHEDULE_DELETE_PERMISSION_KEY: SchedulePermissionKey = 'schedule.delete';

/** Reading the calling agent's own routines. */
export const SCHEDULE_LIST_PERMISSION_KEY: SchedulePermissionKey = 'schedule.list';

/** Pausing or resuming one of the calling agent's routines. */
export const SCHEDULE_SET_ENABLED_PERMISSION_KEY: SchedulePermissionKey = 'schedule.set_enabled';

/** Editing one of the calling agent's routines in place. */
export const SCHEDULE_UPDATE_PERMISSION_KEY: SchedulePermissionKey = 'schedule.update';

/** The tool ids the model calls and every registration site keys on. */
export const SCHEDULE_CREATE_TOOL_NAME = 'create_schedule';
export const SCHEDULE_DELETE_TOOL_NAME = 'delete_schedule';
export const SCHEDULE_LIST_TOOL_NAME = 'list_schedules';
export const SCHEDULE_SET_ENABLED_TOOL_NAME = 'set_schedule_enabled';
export const SCHEDULE_UPDATE_TOOL_NAME = 'update_schedule';

/**
 * The prefix every routine permission target carries.
 *
 * Structural, for the reason `capability:` and `agent:` are: a folder-grant
 * pattern is an absolute path ending in `/**`, and no such pattern can ever
 * match a string that does not start with `/`. A folder grant therefore cannot
 * leak onto a routine however the ruleset compiler is later changed.
 */
export const SCHEDULE_TARGET_PREFIX = 'schedule:';

/**
 * The target for a create, which has no id yet: the routine does not exist
 * until the call is allowed, so the target names the act's whole class rather
 * than inventing an identity the store has not minted.
 */
export const SCHEDULE_CREATE_TARGET = `${SCHEDULE_TARGET_PREFIX}new`;

/**
 * The target for a list, which reads every routine the agent owns — a rule
 * scoped to one entry would describe something the call does not do (the
 * `capability:*` shape).
 */
export const SCHEDULE_LIST_TARGET = `${SCHEDULE_TARGET_PREFIX}*`;

/** The permission target for one existing routine: `schedule:<id>`. */
export function scheduleTarget(scheduleId: string): string {
  return `${SCHEDULE_TARGET_PREFIX}${scheduleId.trim()}`;
}
