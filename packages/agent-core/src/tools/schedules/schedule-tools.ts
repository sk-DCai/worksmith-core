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
const CREATE_DESCRIPTION = `Set up a repeating routine for yourself. At the times the cron expression names, a fresh run of this agent starts on its own and follows the routine's prompt. cron is FIVE fields — minute hour day-of-month month day-of-week — e.g. "0 9 * * 1-5" is weekdays at 09:00 and "*/5 * * * *" is every 5 minutes; the finest cadence is one minute. Times are read in the given IANA timeZone (e.g. "America/New_York"); omit it to use the user's own local zone, which is the right default whenever the user names a clock time. The prompt must be complete, self-contained instructions for that future run: it starts with fresh context and cannot see this conversation, so spell out what to do, where to look, and how to report. executionMode "continuing" keeps one ongoing task across runs — right for watchers, since the stable task carries thread continuity and chat-scoped remembered approvals; "standalone" starts an independent task each time — right for self-contained digests. To change an existing routine, edit it with ${SCHEDULE_UPDATE_TOOL_NAME} — never delete-and-recreate, which mints a new id and discards its history.`;

const UPDATE_DESCRIPTION = `Change one of this agent's own routines in place, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns — the right tool for "make it every 5 minutes", a reworded prompt, a rename, or a new rate cap. Only the fields given change; omitted fields keep their current values, and the routine keeps its id, its run history, and (for a continuing routine) its ongoing task. cron and timeZone follow ${SCHEDULE_CREATE_TOOL_NAME}'s rules — five-field cron, IANA zone — and changing either re-bases the next firing from now, so the old cadence queues no catch-up runs. rateCap: null removes an existing cap; omitting rateCap keeps it. To pause or resume use ${SCHEDULE_SET_ENABLED_TOOL_NAME}; use ${SCHEDULE_DELETE_TOOL_NAME} only when the routine should stop existing.`;

const LIST_DESCRIPTION = `List the routines this agent has set up for itself. Each entry carries the id that ${SCHEDULE_UPDATE_TOOL_NAME}, ${SCHEDULE_SET_ENABLED_TOOL_NAME} and ${SCHEDULE_DELETE_TOOL_NAME} take, plus the cadence, time zone, whether it is currently paused, and the prompt its runs follow.`;

const SET_ENABLED_DESCRIPTION = `Pause (enabled: false) or resume (enabled: true) one of this agent's own routines, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns. A paused routine keeps its definition but starts nothing until resumed.`;

const DELETE_DESCRIPTION = `Permanently remove one of this agent's own routines, addressed by the id ${SCHEDULE_LIST_TOOL_NAME} returns. Work the routine already finished is kept. Delete only when the routine should stop existing: to change one instead, use ${SCHEDULE_UPDATE_TOOL_NAME}, which keeps its id, history and ongoing task.`;

/**
 * The sentences the model reads for each refusal. Compile-time constants, in
 * the a2a family's shape: a refused create is a normal outcome of a tool that
 * SUCCEEDED at deciding — nothing broke, and `{ok:false}` plus a note says so
 * without a stack trace ever reaching the transcript.
 */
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
    cron: z.string().trim().min(1).max(200),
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
    cron: schedule.cron,
    timeZone: schedule.timeZone,
    executionMode: schedule.executionMode,
    enabled: schedule.enabled,
    nextRunAt: schedule.nextRunAt,
    lastRunAt: schedule.lastRunAt,
    prompt: schedule.prompt,
  };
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
      // The protocol schema is the store's own validator, run HERE first so a
      // bad cron or zone comes back as named problems the model can fix, not as
      // a thrown ZodError the transcript would render as a failure.
      const request = createScheduleRequestSchema.safeParse({
        title: input.title,
        cron: input.cron,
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
      if (!ctx.cadenceReachable(request.data.cron, request.data.timeZone)) {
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
      const changes = {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.cron === undefined ? {} : { cron: input.cron }),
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
      const cron = request.data.cron ?? current.cron;
      const timeZone = request.data.timeZone ?? current.timeZone;
      const cadenceTouched = request.data.cron !== undefined || request.data.timeZone !== undefined;
      if (cadenceTouched && !ctx.cadenceReachable(cron, timeZone)) {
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
      summarize: (toolInput) => summarizeScheduleCreate(toolInput, ctx.defaultTimeZone()),
    }),
    [SCHEDULE_UPDATE_TOOL_NAME]: attachGatedToolMetadata(updateTool, {
      permissionKey: SCHEDULE_UPDATE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      // The card's job is WHAT CHANGES: every changed field as old → new, the
      // old halves read from the routine's stored row.
      summarize: (toolInput) =>
        summarizeScheduleUpdate(toolInput, currentScheduleForCard(toolInput)),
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
      summarize: (toolInput) => summarizeScheduleSetEnabled(toolInput),
    }),
    [SCHEDULE_DELETE_TOOL_NAME]: attachGatedToolMetadata(deleteTool, {
      permissionKey: SCHEDULE_DELETE_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      summarize: (toolInput) => summarizeScheduleDelete(toolInput),
    }),
  };
}
