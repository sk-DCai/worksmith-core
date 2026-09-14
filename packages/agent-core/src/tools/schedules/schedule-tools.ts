// The five-tool routine family: an agent setting up, reading, editing, pausing
// and removing its OWN standing schedules from inside a chat.
//
// WHAT A CREATE ACTUALLY COMMITS. The durable scheduler is already shipped: a
// row in the schedules table is picked up by the automation pump within a
// second of being written, and from then on a fresh run of this agent starts at
// every cron occurrence with nobody watching. So the create tool is the seam
// where "set up a routine to check X every morning" becomes standing,
// unattended model work — which is why `schedule.create` asks by default
// (compile-ruleset.ts) while the read allows.
//
// SELF ONLY, STRUCTURALLY. No tool here takes an agent id: the owner comes from
// the gate's trusted per-run state (`ctx.owner()`), every read filters to it,
// and every write refuses an id the caller does not own — refusing an unknown
// id and someone else's id with the SAME sentence, so the tool cannot be used
// to probe which routines other agents keep.
//
// THE CEILING. Twenty-five routines per agent, checked at create. A model in a
// loop that keeps "helpfully" scheduling follow-ups would otherwise mint
// unbounded future work for itself; the cap turns that runaway into one honest
// refusal the model can act on. Twenty-five is far above any real workload
// (a person curating routines by hand keeps a handful) and far below runaway.

import {
  type CreateScheduleRequest,
  createScheduleRequestSchema,
  type ScheduleDef,
  scheduleShapeIssue,
  updateScheduleRequestSchema,
} from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import {
  SCHEDULE_CREATE_PERMISSION_KEY,
  SCHEDULE_CREATE_TOOL_NAME,
  SCHEDULE_DELETE_PERMISSION_KEY,
  SCHEDULE_DELETE_TOOL_NAME,
  SCHEDULE_LIST_PERMISSION_KEY,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_SET_ENABLED_PERMISSION_KEY,
  SCHEDULE_SET_ENABLED_TOOL_NAME,
  SCHEDULE_UPDATE_PERMISSION_KEY,
  SCHEDULE_UPDATE_TOOL_NAME,
} from './permission-keys.js';
import type { AgentScheduleOwner, AgentSchedulesToolContext } from './schedules-port.js';
import {
  summarizeScheduleCreate,
  summarizeScheduleDelete,
  summarizeScheduleList,
  summarizeScheduleSetEnabled,
  summarizeScheduleUpdate,
} from './summaries.js';

/** The most routines one agent may keep; see the head-of-file note. */
export const MAX_SCHEDULES_PER_AGENT = 25;

/**
 * The model-facing descriptions TEACH the contract, because every wrong
 * assumption here costs a whole turn — or worse, mints a routine whose future
 * runs fail the same way forever. The create description carries the four facts
 * a model reliably gets wrong: the cron dialect and its one-minute floor, the
 * time zone, that the prompt must be self-contained (the future run starts with
 * fresh context), and that changes go through the edit tool — a delete plus a
 * recreate mints a new id, drops run history, and (for a continuing routine)
 * abandons the stable task that carries thread continuity and remembered
 * approvals, which is exactly what that mode exists to keep.
 */
/**
 * The create tool's description, which now has to teach TWO shapes and the one
 * fact that used to cost a whole conversation.
 *
 * "Remind me in five minutes" had no shape to land in: the only cadence on
 * offer was a repeating cron, so the model set an every-five-minutes one and
 * promised to delete the routine after the first run — a promise an unattended
 * run cannot keep, because deleting a routine asks the user every time. The
 * reminder fired five times and parked five consent cards. So it says plainly
 * that a single reminder is `runAt`, and that a routine cannot delete itself
 * without the user.
 *
 * A COMPILE-TIME CONSTANT, and it has to stay one. A turn's tool definitions —
 * names, descriptions, schemas — are fingerprinted into its durable checkpoint
 * (`fingerprintTools`), and a resume that re-builds the set re-hashes it: a
 * description that moved is read as "the tools changed under this run" and the
 * resume is refused before any dispatch. Interpolating the clock here therefore
 * broke every approval resume in the app with the opaque boundary error — the
 * exact live defect `approved-write-resume.integration.test.ts` exists to catch.
 * The current time is a VOLATILE fact, so it never rides a tool DEFINITION. The
 * per-turn system prompt states it (`buildCurrentTimeFragment`) — the one lane
 * excluded from both this fingerprint and the capability epoch — and
 * {@link SCHEDULE_LIST_TOOL_NAME} re-reads the host's clock and zone in a tool
 * RESULT when a long piece of work may have moved it on.
 */
const CREATE_DESCRIPTION = `Set up a routine for yourself: either something that REPEATS, or a ONE-OFF that happens once. Pass exactly one of cron and runAt. runAt is a single absolute time in ISO-8601 (e.g. "2026-09-04T19:45:00+05:00" or a Z instant) — the right shape for "remind me in five minutes" or "at 7:45 tonight"; it fires once and then turns itself off, and you never have to remove it. cron is FIVE fields — minute hour day-of-month month day-of-week — e.g. "0 9 * * 1-5" is weekdays at 09:00 and "*/5 * * * *" is every 5 minutes; the finest cadence is one minute, and the first firing is the next matching mark AFTER now, never the current minute. Your instructions state the current date and time as this turn started: work a relative or clock time ("in five minutes", "at 7:45 tonight") out from that, and call ${SCHEDULE_LIST_TOOL_NAME} for a fresh reading when a long piece of work may have moved the clock on. Times are read in the given IANA timeZone; omit it to use the user's own. The prompt must be complete, self-contained instructions for that future run: it starts with fresh context and cannot see this conversation, so spell out what to do, where to look, and how to report. executionMode "continuing" keeps one ongoing task across runs — right for watchers, since the stable task carries thread continuity and chat-scoped remembered approvals; "standalone" starts an independent task each time — right for self-contained digests. A routine's own unattended runs CANNOT delete or pause a DIFFERENT routine without asking the user, so never promise that a repeating routine will remove itself — use runAt instead. To change an existing routine, edit it with ${SCHEDULE_UPDATE_TOOL_NAME} — never delete-and-recreate, which mints a new id and discards its history. Never quote an id, a cron expression or an ISO timestamp back to the user; say the cadence or the time in their own words.`;

/** Also a compile-time constant, for {@link CREATE_DESCRIPTION}'s reason. */
const UPDATE_DESCRIPTION = `Change one of this agent's own routines in place, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns — the right tool for "make it every 5 minutes", "make that a one-off tomorrow at 8", a reworded prompt, a rename, or a new rate cap. Only the fields given change; omitted fields keep their current values, and the routine keeps its id, its run history, and (for a continuing routine) its ongoing task. cron and runAt are the two shapes from ${SCHEDULE_CREATE_TOOL_NAME}: naming one CLEARS the other, and naming both is refused. Changing the cadence, the moment or the zone re-bases the next firing from now, so the old shape queues no catch-up runs. Work any clock time the user names out from the current time your instructions state; ${SCHEDULE_LIST_TOOL_NAME} re-reads the host's clock and zone when you need it fresh. rateCap: null removes an existing cap; omitting rateCap keeps it. To pause or resume use ${SCHEDULE_SET_ENABLED_TOOL_NAME}; use ${SCHEDULE_DELETE_TOOL_NAME} only when the routine should stop existing.`;

const LIST_DESCRIPTION = `List the routines this agent has set up for itself, AND the host's current time and time zone — a fresh reading of the clock your instructions already state, worth taking before turning "in five minutes" or "at 7:45" into a moment at the end of a long piece of work. Each entry carries the id that ${SCHEDULE_UPDATE_TOOL_NAME}, ${SCHEDULE_SET_ENABLED_TOOL_NAME} and ${SCHEDULE_DELETE_TOOL_NAME} take, plus its shape (cron for a repeating routine, runAt for a one-off), the time zone, whether it is currently paused, and the prompt its runs follow. Describe these to the user in their own words — "every 5 minutes", "once, today at 7:45 PM" — never as an id, a cron expression or an ISO timestamp.`;

const SET_ENABLED_DESCRIPTION = `Pause (enabled: false) or resume (enabled: true) one of this agent's own routines, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns. A paused routine keeps its definition but starts nothing until resumed. Pausing or resuming ANOTHER routine from inside an unattended run asks the user first; only the routine that started the run can do it without asking.`;

const DELETE_DESCRIPTION = `Permanently remove one of this agent's own routines, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns. Work the routine already finished is kept. Delete only when the routine should stop existing: to change one instead, use ${SCHEDULE_UPDATE_TOOL_NAME}, which keeps its id, history and ongoing task. Deleting ANOTHER routine from inside an unattended run asks the user first — a run nobody is watching then stops until they answer — so never plan a routine around deleting itself; a one-off (${SCHEDULE_CREATE_TOOL_NAME} with runAt) needs no cleanup at all.`;

/**
 * The sentences the model reads for each refusal. Compile-time constants, in
 * the a2a family's shape: a refused create is a normal outcome of a tool that
 * SUCCEEDED at deciding — nothing broke, and `{ok:false}` plus a note says so
 * without a stack trace ever reaching the transcript.
 */
/**
 * The one-off shape's own refusals, in the family's `{ok:false}` + note voice.
 *
 * The past-moment one NAMES the current time: no tool definition may carry a
 * clock (see {@link CREATE_DESCRIPTION}) and the prompt's statement of it is as
 * of the turn's start, so a refusal that only said "that is in the past" would
 * leave the model guessing a second time. Saying the instant turns one wrong
 * guess into one correct retry.
 */
const SHAPE_NOTES = {
  pastMoment: (now: string, hostZone: string): string =>
    `That time has already gone by, so a one-off set for it would never fire. Nothing was saved. It is now ${now} and the user's zone is ${hostZone} — use a moment after that, or tell the user the time has passed.`,
  unreadable_moment:
    'runAt must be a single absolute time in ISO-8601, like "2026-09-04T19:45:00+05:00". Nothing was saved.',
} as const;

const NOTES = {
  unavailable:
    'This run has no usable identity right now, so nothing was created or changed. Tell the user to try again from a normal chat.',
  limit_reached: `This agent already keeps ${MAX_SCHEDULES_PER_AGENT} routines, which is the most one agent may have, so nothing was created. Delete a routine that is no longer needed first, or tell the user the limit was reached.`,
  invalid: 'Nothing was created. Fix the problems listed and try again.',
  invalid_update: 'Nothing was changed. Fix the problems listed and try again.',
  unreachable_cadence:
    'That cron expression is five-field-valid but names a moment that never comes (like a day-of-month the month does not have), so it would never fire. Nothing was saved — fix the cadence and try again.',
  nothing_to_change:
    'The call named no fields to change, so nothing was changed. Pass at least one of title, prompt, cron, timeZone or rateCap.',
  save_failed:
    'The routine could not be saved, so nothing was created. Tell the user it did not work rather than trying the same call again.',
  unknown_schedule: `This agent has no routine with that id, so nothing was changed. Check the id with ${SCHEDULE_LIST_TOOL_NAME} — routines belonging to other agents cannot be managed from here.`,
  created:
    'The routine is saved and active — it will now start on its own at the scheduled times, with no further step needed. Tell the user it is set up.',
  updated:
    'The routine is changed in place — same routine, same id, same history. The changes apply from its next firing; if the cadence moved, the next firing was re-based from now.',
  paused: 'The routine is paused. It keeps its definition but starts nothing until resumed.',
  resumed: 'The routine is active again and will start at its scheduled times.',
  deleted: 'The routine is permanently removed and will never start again.',
  no_schedules: 'This agent has no routines yet.',
} as const;

const MAX_ID_CHARS = 200;

const createInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    /** Exactly one of `cron` and `runAt`; the execute path says which is wrong. */
    cron: z.string().trim().min(1).max(200).optional(),
    runAt: z.string().trim().min(1).max(64).optional(),
    prompt: z.string().trim().min(1).max(65_536),
    timeZone: z.string().trim().min(1).max(100).optional(),
    executionMode: z.enum(['standalone', 'continuing']).optional(),
  })
  .strict();

/**
 * The edit tool's partial input: `scheduleId` plus any fields to change.
 * Bounds mirror the create schema's; the protocol schema stays the real
 * validator, run in the execute path so problems come back friendly. `rateCap`
 * distinguishes absent (keep the routine's cap) from explicit null (clear it).
 */
const updateInputSchema = z
  .object({
    scheduleId: z.string().trim().min(1).max(MAX_ID_CHARS),
    title: z.string().trim().min(1).max(200).optional(),
    cron: z.string().trim().min(1).max(200).optional(),
    runAt: z.string().trim().min(1).max(64).optional(),
    prompt: z.string().trim().min(1).max(65_536).optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    rateCap: z
      .object({
        maxRuns: z.number().int().positive(),
        windowMs: z.number().int().positive(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const listInputSchema = z.object({}).strict();

const setEnabledInputSchema = z
  .object({
    scheduleId: z.string().trim().min(1).max(MAX_ID_CHARS),
    enabled: z.boolean(),
  })
  .strict();

const deleteInputSchema = z
  .object({ scheduleId: z.string().trim().min(1).max(MAX_ID_CHARS) })
  .strict();

/**
 * One protocol-schema issue, rewritten for a model that has to fix the call.
 * The two fields models actually get wrong (cron dialect, zone spelling) get a
 * corrective sentence; everything else keeps the schema's own message with the
 * field named, which is enough to act on and can never go stale.
 */
function friendlyProblem(issue: z.ZodIssue): string {
  if (issue.path[0] === 'cron') {
    return 'cron must be a five-field expression — minute hour day-of-month month day-of-week, like "0 9 * * 1-5" — and the finest cadence is one minute.';
  }
  if (issue.path[0] === 'timeZone') {
    return 'timeZone must be an IANA zone name like "America/New_York", "Europe/Berlin" or "UTC".';
  }
  const field = issue.path.join('.');
  return field.length === 0 ? issue.message : `${field}: ${issue.message}`;
}

/** The fields of a routine the model needs back; never the internal trigger row. */
function scheduleView(schedule: ScheduleDef) {
  return {
    id: schedule.id,
    title: schedule.title,
    // Exactly one of the two is set; the model reads the shape off which.
    cron: schedule.cron,
    runAt: schedule.runAt,
    timeZone: schedule.timeZone,
    executionMode: schedule.executionMode,
    enabled: schedule.enabled,
    nextRunAt: schedule.nextRunAt,
    lastRunAt: schedule.lastRunAt,
    prompt: schedule.prompt,
  };
}

/**
 * A `runAt` the model wrote, as the absolute instant the store keeps — or a
 * refusal the model can act on.
 *
 * The model may spell the moment in any offset ("…T19:45:00+05:00" is what a
 * Karachi user's 7:45 PM looks like); the store keeps one instant. A moment
 * already past is refused rather than saved: a one-off armed for the past never
 * fires, and a routine that silently never fires is the worst outcome of all —
 * it looks set up.
 */
function readMoment(
  runAt: string,
  now: string,
  hostZone: string
): { readonly iso: string } | { readonly note: string } {
  const parsed = Date.parse(runAt);
  if (!Number.isFinite(parsed)) return { note: SHAPE_NOTES.unreadable_moment };
  if (parsed <= Date.parse(now)) return { note: SHAPE_NOTES.pastMoment(now, hostZone) };
  return { iso: new Date(parsed).toISOString() };
}

/**
 * The routines this agent has. REMOVED routines are not among them: the store
 * keeps their rows so a run's chat posts can still be given the routine's name,
 * and they are no more a routine the agent can act on than one that never
 * existed.
 */
function ownedSchedules(
  ctx: AgentSchedulesToolContext,
  owner: AgentScheduleOwner
): readonly ScheduleDef[] {
  return ctx.store
    .listSchedules()
    .filter((schedule) => schedule.agentId === owner.agentId && schedule.deletedAt === null);
}

/**
 * The routine an id names, IF the calling agent owns it. Unknown, removed and
 * someone-else's all answer identically (null), so the tools cannot be used to
 * probe what other agents keep.
 */
function ownedSchedule(
  ctx: AgentSchedulesToolContext,
  owner: AgentScheduleOwner,
  scheduleId: string
): ScheduleDef | null {
  return ownedSchedules(ctx, owner).find((schedule) => schedule.id === scheduleId) ?? null;
}

export function buildScheduleTools(ctx: AgentSchedulesToolContext): ToolSet {
  const createTool = tool({
    description: CREATE_DESCRIPTION,
    inputSchema: createInputSchema,
    async execute(input: z.infer<typeof createInputSchema>) {
      const owner = ctx.owner();
      if (owner === null) {
        return { ok: false as const, created: false as const, note: NOTES.unavailable };
      }
      const existing = ownedSchedules(ctx, owner);
      if (existing.length >= MAX_SCHEDULES_PER_AGENT) {
        return { ok: false as const, created: false as const, note: NOTES.limit_reached };
      }
      // A routine repeats OR happens once — the one rule both shapes share,
      // asked of the tool input before anything else so "both" and "neither"
      // come back as a sentence rather than as a store throw.
      const shapeIssue = scheduleShapeIssue({
        cron: input.cron ?? null,
        runAt: input.runAt ?? null,
      });
      if (shapeIssue !== null) {
        return {
          ok: false as const,
          created: false as const,
          note: NOTES.invalid,
          problems: [shapeIssue],
        };
      }
      const moment =
        input.runAt === undefined
          ? null
          : readMoment(input.runAt, ctx.now(), ctx.defaultTimeZone());
      if (moment !== null && 'note' in moment) {
        return {
          ok: false as const,
          created: false as const,
          note: NOTES.invalid,
          problems: [moment.note],
        };
      }
      // The protocol schema is the store's own validator, run HERE first so a
      // bad cron or zone comes back as named problems the model can fix, not as
      // a thrown ZodError the transcript would render as a failure.
      const request = createScheduleRequestSchema.safeParse({
        title: input.title,
        ...(input.cron === undefined ? {} : { cron: input.cron }),
        ...(moment === null ? {} : { runAt: moment.iso }),
        prompt: input.prompt,
        // The host zone, exactly as the New-routine dialog defaults it: the
        // model does not know the user's zone, and a UTC fallback would run
        // "7:30" routines at the wrong local hour without anyone noticing.
        timeZone: input.timeZone ?? ctx.defaultTimeZone(),
        agentId: owner.agentId,
        // Dialog parity, deliberately: the admission gate re-authorizes a
        // project against the agent's live folder grants at EVERY firing and
        // the pump treats a project refusal as unrecoverable, so a stamped
        // project would let one revoked grant silently halt all automation
        // (see automation-service.ts's project_* rethrow).
        projectId: null,
        executionMode: input.executionMode ?? 'standalone',
        rateCap: null,
        enabled: true,
      } satisfies z.input<typeof createScheduleRequestSchema>);
      if (!request.success) {
        return {
          ok: false as const,
          created: false as const,
          note: NOTES.invalid,
          problems: request.error.issues.map(friendlyProblem),
        };
      }
      // Probed with the store's own occurrence computation, so a never-firing
      // cadence is a named, fixable problem here instead of a throw mid-insert
      // that could only be reported as "it did not work".
      // A one-off has no cadence to probe — `readMoment` already refused a
      // moment in the past.
      if (
        request.data.cron !== undefined &&
        !ctx.cadenceReachable(request.data.cron, request.data.timeZone)
      ) {
        return {
          ok: false as const,
          created: false as const,
          note: NOTES.invalid,
          problems: [NOTES.unreachable_cadence],
        };
      }
      try {
        const schedule = ctx.store.createSchedule(request.data satisfies CreateScheduleRequest);
        return {
          ok: true as const,
          created: true as const,
          schedule: scheduleView(schedule),
          note: NOTES.created,
        };
      } catch {
        // The store re-validates and SQLite enforces its own checks; whatever
        // it objected to, a stack trace is not an answer the model can act on.
        return { ok: false as const, created: false as const, note: NOTES.save_failed };
      }
    },
  });

  const updateTool = tool({
    description: UPDATE_DESCRIPTION,
    inputSchema: updateInputSchema,
    async execute(input: z.infer<typeof updateInputSchema>) {
      const owner = ctx.owner();
      if (owner === null) {
        return { ok: false as const, updated: false as const, note: NOTES.unavailable };
      }
      const current = ownedSchedule(ctx, owner, input.scheduleId);
      if (current === null) {
        return { ok: false as const, updated: false as const, note: NOTES.unknown_schedule };
      }
      // Spread-omit rather than pass-undefined: absent means "keep the row's
      // value" all the way down, and the strict protocol schema stays clean.
      if (input.cron !== undefined && input.runAt !== undefined) {
        return {
          ok: false as const,
          updated: false as const,
          note: NOTES.invalid_update,
          problems: [scheduleShapeIssue({ cron: input.cron, runAt: input.runAt }) ?? ''],
        };
      }
      const moment =
        input.runAt === undefined
          ? null
          : readMoment(input.runAt, ctx.now(), ctx.defaultTimeZone());
      if (moment !== null && 'note' in moment) {
        return {
          ok: false as const,
          updated: false as const,
          note: NOTES.invalid_update,
          problems: [moment.note],
        };
      }
      const changes = {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.cron === undefined ? {} : { cron: input.cron }),
        ...(moment === null ? {} : { runAt: moment.iso }),
        ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
        ...(input.rateCap === undefined ? {} : { rateCap: input.rateCap }),
      };
      if (Object.keys(changes).length === 0) {
        return { ok: false as const, updated: false as const, note: NOTES.nothing_to_change };
      }
      // The store's own validator, run HERE first for the create tool's
      // reason: a bad cron or zone comes back as named problems, not a throw.
      const request = updateScheduleRequestSchema.safeParse({
        id: input.scheduleId,
        ...changes,
      });
      if (!request.success) {
        return {
          ok: false as const,
          updated: false as const,
          note: NOTES.invalid_update,
          problems: request.error.issues.map(friendlyProblem),
        };
      }
      // Any cadence-touching edit is probed as the PAIR it will run under —
      // the new cron in the new zone, each falling back to the row's value —
      // with the store's own occurrence computation, the create path's reason.
      // Only a routine that will still HAVE a cadence after the edit is probed:
      // an edit that moves it to a one-off has a moment instead, already
      // checked by `readMoment`.
      const cron = request.data.runAt !== undefined ? null : (request.data.cron ?? current.cron);
      const timeZone = request.data.timeZone ?? current.timeZone;
      const cadenceTouched = request.data.cron !== undefined || request.data.timeZone !== undefined;
      if (cadenceTouched && cron !== null && !ctx.cadenceReachable(cron, timeZone)) {
        return {
          ok: false as const,
          updated: false as const,
          note: NOTES.invalid_update,
          problems: [NOTES.unreachable_cadence],
        };
      }
      // The ownership check can race a concurrent delete; the store THROWS
      // `not_found` when the row vanished, and the honest answer is the same
      // unknown-id sentence the toggle and delete give.
      try {
        const schedule = ctx.store.updateSchedule(request.data);
        return {
          ok: true as const,
          updated: true as const,
          schedule: scheduleView(schedule),
          note: NOTES.updated,
        };
      } catch {
        return { ok: false as const, updated: false as const, note: NOTES.unknown_schedule };
      }
    },
  });

  const listTool = tool({
    description: LIST_DESCRIPTION,
    inputSchema: listInputSchema,
    async execute() {
      const owner = ctx.owner();
      if (owner === null) {
        return { ok: false as const, schedules: [], note: NOTES.unavailable };
      }
      const schedules = ownedSchedules(ctx, owner).map(scheduleView);
      return {
        ok: true as const,
        // The host's clock, answered HERE rather than in any description: a
        // tool definition is fingerprinted into the run's checkpoint and a
        // moving one breaks every resume (see `CREATE_DESCRIPTION`). A result
        // is free to change, and this is the only place the model can learn
        // what time it is where the user is.
        now: ctx.now(),
        timeZone: ctx.defaultTimeZone(),
        schedules,
        ...(schedules.length === 0 ? { note: NOTES.no_schedules } : {}),
      };
    },
  });

  const setEnabledTool = tool({
    description: SET_ENABLED_DESCRIPTION,
    inputSchema: setEnabledInputSchema,
    async execute(input: z.infer<typeof setEnabledInputSchema>) {
      const owner = ctx.owner();
      if (owner === null) {
        return { ok: false as const, changed: false as const, note: NOTES.unavailable };
      }
      if (ownedSchedule(ctx, owner, input.scheduleId) === null) {
        return { ok: false as const, changed: false as const, note: NOTES.unknown_schedule };
      }
      // The ownership check can race a concurrent delete (the Routines panel,
      // another run). The store THROWS `not_found` when the whole arrangement
      // is gone — a null `schedule` covers only a dangling trigger row — so
      // both shapes are folded to the same honest answer rather than letting a
      // raw store error reach the transcript.
      let outcome: ReturnType<AgentSchedulesToolContext['store']['setEnabled']>;
      try {
        outcome = ctx.store.setEnabled({ id: input.scheduleId, enabled: input.enabled });
      } catch {
        return { ok: false as const, changed: false as const, note: NOTES.unknown_schedule };
      }
      if (outcome.schedule === null) {
        return { ok: false as const, changed: false as const, note: NOTES.unknown_schedule };
      }
      return {
        ok: true as const,
        changed: true as const,
        scheduleId: outcome.schedule.id,
        enabled: outcome.schedule.enabled,
        note: outcome.schedule.enabled ? NOTES.resumed : NOTES.paused,
      };
    },
  });

  const deleteTool = tool({
    description: DELETE_DESCRIPTION,
    inputSchema: deleteInputSchema,
    async execute(input: z.infer<typeof deleteInputSchema>) {
      const owner = ctx.owner();
      if (owner === null) {
        return { ok: false as const, deleted: false as const, note: NOTES.unavailable };
      }
      if (ownedSchedule(ctx, owner, input.scheduleId) === null) {
        return { ok: false as const, deleted: false as const, note: NOTES.unknown_schedule };
      }
      // Same race, same fold: a concurrent removal makes the store throw
      // `not_found`, and the model's honest answer is the unknown-id sentence.
      let outcome: ReturnType<AgentSchedulesToolContext['store']['delete']>;
      try {
        outcome = ctx.store.delete({ id: input.scheduleId });
      } catch {
        return { ok: false as const, deleted: false as const, note: NOTES.unknown_schedule };
      }
      if (outcome.deletedScheduleId === null) {
        return { ok: false as const, deleted: false as const, note: NOTES.unknown_schedule };
      }
      return {
        ok: true as const,
        deleted: true as const,
        scheduleId: outcome.deletedScheduleId,
        note: NOTES.deleted,
      };
    },
  });

  // The stored routine an update card shows the "old" halves of its old → new
  // lines from — trusted state, never model input. Read defensively: a card
  // must render whatever the input was, so a failed lookup degrades the card
  // to new-values-only rather than throwing at the consent surface.
  const currentScheduleForCard = (toolInput: unknown): ScheduleDef | null => {
    try {
      const owner = ctx.owner();
      if (owner === null) return null;
      const scheduleId =
        typeof toolInput === 'object' && toolInput !== null
          ? (toolInput as { scheduleId?: unknown }).scheduleId
          : undefined;
      return typeof scheduleId === 'string' ? ownedSchedule(ctx, owner, scheduleId) : null;
    } catch {
      return null;
    }
  };

  // Every tool carries gate metadata with a NON-filesystem target kind — the
  // line that keeps the family reachable at all: without it the gate's fs seams
  // read `input.path`, find nothing, and refuse every call `out_of_grant` with
  // no card. `capability` on the a2a precedent: of the declared kinds it is the
  // one that means "an addressable thing that is not a place", which is what a
  // routine id is.
  return {
    [SCHEDULE_CREATE_TOOL_NAME]: attachGatedToolMetadata(createTool, {
      permissionKey: SCHEDULE_CREATE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      // The card shows the zone the routine will actually be read in — the
      // call's own, or the host default the execute path fills — because a
      // cadence without its zone understates what is being consented to.
      summarize: (toolInput) =>
        summarizeScheduleCreate(toolInput, ctx.defaultTimeZone(), ctx.now()),
    }),
    [SCHEDULE_UPDATE_TOOL_NAME]: attachGatedToolMetadata(updateTool, {
      permissionKey: SCHEDULE_UPDATE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      // The card's job is WHAT CHANGES: every changed field as old → new, the
      // old halves read from the routine's stored row.
      summarize: (toolInput) =>
        summarizeScheduleUpdate(
          toolInput,
          currentScheduleForCard(toolInput),
          ctx.defaultTimeZone(),
          ctx.now()
        ),
    }),
    [SCHEDULE_LIST_TOOL_NAME]: attachGatedToolMetadata(listTool, {
      permissionKey: SCHEDULE_LIST_PERMISSION_KEY,
      riskProfile: 'low',
      targetKind: 'capability',
      summarize: () => summarizeScheduleList(),
    }),
    [SCHEDULE_SET_ENABLED_TOOL_NAME]: attachGatedToolMetadata(setEnabledTool, {
      permissionKey: SCHEDULE_SET_ENABLED_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      // The routine's own TITLE, read from its stored row, for the delete
      // card's reason: "one of its own routines" names none of them.
      summarize: (toolInput) =>
        summarizeScheduleSetEnabled(toolInput, currentScheduleForCard(toolInput)),
    }),
    [SCHEDULE_DELETE_TOOL_NAME]: attachGatedToolMetadata(deleteTool, {
      permissionKey: SCHEDULE_DELETE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      // The routine's own TITLE, read from its stored row: "delete one of its
      // own routines" told the reader nothing about WHICH one.
      summarize: (toolInput) =>
        summarizeScheduleDelete(toolInput, currentScheduleForCard(toolInput)),
    }),
  };
}
