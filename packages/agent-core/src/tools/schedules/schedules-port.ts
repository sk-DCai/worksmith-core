// The narrow seam the routine tools call, and the trusted identity they act as.
//
// The port is store-shaped on purpose: `AutomationStore` in `@worksmith/db`
// satisfies it structurally, so the composition passes the real store with no
// adapter — but agent-core keeps no dependency on the db package, and a test
// can stand in an in-memory fake. Scoping to the CALLING agent is the tools'
// job, not the port's: the store is workspace-wide, and the tool layer filters
// every read and refuses every write that names a routine the caller does not
// own, so a wider port method can never widen what the model reaches.

import type {
  CreateScheduleRequest,
  DeleteAutomationRequest,
  DeleteAutomationResult,
  ScheduleDef,
  SetAutomationEnabledRequest,
  SetAutomationEnabledResult,
  UpdateScheduleRequest,
} from '@worksmith/protocol';

/** The five store operations the routine tools are built over. */
export interface AgentSchedulesPort {
  createSchedule(input: CreateScheduleRequest): ScheduleDef;
  listSchedules(): readonly ScheduleDef[];
  setEnabled(input: SetAutomationEnabledRequest): SetAutomationEnabledResult;
  delete(input: DeleteAutomationRequest): DeleteAutomationResult;
  /** Edits one schedule in place; throws `not_found` when the row is gone. */
  updateSchedule(input: UpdateScheduleRequest): ScheduleDef;
}

/**
 * Who is acting, resolved from trusted gate state and never from tool input.
 * There is deliberately no `agentId` parameter on any routine tool: a
 * model-settable owner would let one agent enroll or delete work as another.
 *
 * Deliberately NO `projectId`: a routine is created project-less (dialog
 * parity). The admission gate re-authorizes a project against the agent's LIVE
 * folder grants at every firing, and the pump treats a project refusal as
 * unrecoverable — so a routine stamped with the calling task's project would
 * let one later grant revocation silently halt the whole automation pump.
 */
export interface AgentScheduleOwner {
  readonly agentId: string;
}

/** Runtime-only context threaded into `buildScheduleTools`. */
export interface AgentSchedulesToolContext {
  readonly store: AgentSchedulesPort;
  /**
   * A function, not a value (F-13's shape): the tool set is built once per turn
   * and executes many calls, and the identity a call acts as must come from the
   * run actually executing it. Null refuses rather than guessing.
   */
  readonly owner: () => AgentScheduleOwner | null;
  /**
   * The host machine's IANA zone, used when the model omits `timeZone` — the
   * same default the New-routine dialog resolves. A UTC fallback here would
   * quietly run "7:30" routines at the wrong local hour for everyone west or
   * east of Greenwich, and nothing in the model's context says the user's zone.
   */
  readonly defaultTimeZone: () => string;
  /**
   * The host machine's current instant, as an ISO-8601 UTC string.
   *
   * A function for {@link AgentSchedulesToolContext.owner}'s reason, and named
   * in the tool DESCRIPTIONS for the same reason `defaultTimeZone` is: nothing
   * in a model's context says what time it is where the user is, so "remind me
   * in five minutes" cannot be turned into a moment without being told. A model
   * that has to guess picks a plausible-looking wrong one.
   */
  readonly now: () => string;
  /**
   * Whether a schema-valid cadence produces any future firing, probed with the
   * SAME computation the store persists (`nextOccurrence`). A five-field cron
   * that never fires (February 31st) otherwise passes validation and then
   * throws mid-insert, which the tool could only report as an opaque failure.
   */
  readonly cadenceReachable: (cron: string, timeZone: string) => boolean;
}
