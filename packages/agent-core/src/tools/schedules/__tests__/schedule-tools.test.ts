// The routine family's contract pins: gate metadata (the lines that keep the
// tools reachable and honestly classified), the self-only boundary, the create
// ceiling, and validation friendliness. The round trip against the REAL
// AutomationStore lives beside the composition (apps/desktop, where the db
// package is a dependency); these tests pin the tool layer's own promises over
// an in-memory port.

import type { CreateScheduleRequest, ScheduleDef } from '@worksmith/protocol';
import type { Tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { fingerprintTools } from '../../../turn-loop/turn-checkpoint.js';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import { buildScheduleTools, MAX_SCHEDULES_PER_AGENT } from '../schedule-tools.js';
import type { AgentSchedulesPort, AgentSchedulesToolContext } from '../schedules-port.js';

const OWNER = { agentId: 'agent-atlas' };

/** The harness's stand-in for the host machine's zone. */
const HOST_ZONE = 'Asia/Karachi';

/** …and for its clock, so the descriptions and the one-off cards are pinned. */
const HOST_NOW = '2026-09-04T14:25:17.000Z';

const scheduleDef = (overrides: Partial<ScheduleDef> = {}): ScheduleDef => ({
  id: 'schedule-1',
  projectId: null,
  agentId: OWNER.agentId,
  title: 'Morning digest',
  cron: '0 9 * * *',
  prompt: 'Summarize the inbox.',
  timeZone: 'UTC',
  enabled: true,
  executionMode: 'standalone',
  batchEvents: false,
  rateCap: null,
  triggerProvenance: 'Started by: Morning digest',
  createdAt: '2026-08-30T08:00:00.000Z',
  nextRunAt: '2026-08-31T09:00:00.000Z',
  lastRunAt: null,
  deletedAt: null,
  runAt: null,
  ...overrides,
});

/** In-memory stand-in for `AutomationStore`, wide like the real one. */
function fakePort(seed: readonly ScheduleDef[] = []): AgentSchedulesPort & {
  rows: ScheduleDef[];
  /** The requests the tool actually sent, so the shape it chose is assertable. */
  created: CreateScheduleRequest[];
} {
  const rows = [...seed];
  const created: CreateScheduleRequest[] = [];
  return {
    rows,
    created,
    createSchedule(input) {
      created.push(input);
      const row = scheduleDef({
        id: `schedule-${rows.length + 1}`,
        agentId: input.agentId,
        projectId: input.projectId,
        title: input.title,
        cron: input.cron ?? null,
        runAt: input.runAt ?? null,
        prompt: input.prompt,
        timeZone: input.timeZone,
        executionMode: input.executionMode,
        enabled: input.enabled,
      });
      rows.push(row);
      return row;
    },
    listSchedules: () => [...rows],
    setEnabled(input) {
      const index = rows.findIndex((row) => row.id === input.id);
      if (index === -1) return { schedule: null, trigger: null };
      rows[index] = { ...rows[index]!, enabled: input.enabled };
      return { schedule: rows[index]!, trigger: null };
    },
    delete(input) {
      const index = rows.findIndex((row) => row.id === input.id);
      if (index === -1) return { deletedScheduleId: null, deletedTriggerId: null };
      rows.splice(index, 1);
      return { deletedScheduleId: input.id, deletedTriggerId: null };
    },
    updateSchedule(input) {
      const index = rows.findIndex((row) => row.id === input.id);
      // The real store throws not_found; the tool must never let it out.
      if (index === -1) throw new Error('Schedule was not found');
      rows[index] = {
        ...rows[index]!,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.cron === undefined ? {} : { cron: input.cron }),
        ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
        ...(input.rateCap === undefined ? {} : { rateCap: input.rateCap }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      };
      return rows[index]!;
    },
  };
}

const context = (
  port: AgentSchedulesPort,
  owner: typeof OWNER | null = OWNER,
  overrides: Partial<AgentSchedulesToolContext> = {}
): AgentSchedulesToolContext => ({
  store: port,
  owner: () => owner,
  defaultTimeZone: () => HOST_ZONE,
  now: () => HOST_NOW,
  cadenceReachable: () => true,
  ...overrides,
});

type Executable = Tool & { execute: (input: unknown, options: unknown) => Promise<unknown> };
const run = async (tools: ReturnType<typeof buildScheduleTools>, name: string, input: unknown) =>
  (tools[name] as Executable).execute(input, { toolCallId: 'call-1', messages: [] });

describe('buildScheduleTools gate metadata', () => {
  it('pins every tool to its key, a non-filesystem target kind, and its risk', () => {
    const tools = buildScheduleTools(context(fakePort()));
    const pins = Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => {
        const metadata = getGatedToolMetadata(definition);
        return [
          name,
          {
            permissionKey: metadata?.permissionKey,
            // The line that keeps the family reachable: a filesystem target
            // kind refuses every call `out_of_grant` before it runs.
            targetKind: metadata?.targetKind,
            riskProfile: metadata?.riskProfile,
          },
        ];
      })
    );
    expect(pins).toEqual({
      create_schedule: {
        permissionKey: 'schedule.create',
        targetKind: 'capability',
        riskProfile: 'medium',
      },
      list_schedules: {
        permissionKey: 'schedule.list',
        targetKind: 'capability',
        riskProfile: 'low',
      },
      set_schedule_enabled: {
        permissionKey: 'schedule.set_enabled',
        targetKind: 'capability',
        riskProfile: 'medium',
      },
      update_schedule: {
        permissionKey: 'schedule.update',
        targetKind: 'capability',
        riskProfile: 'medium',
      },
      delete_schedule: {
        permissionKey: 'schedule.delete',
        targetKind: 'capability',
        riskProfile: 'medium',
      },
    });
  });

  it('addresses the mutating cards at one routine and the create at the class', () => {
    const tools = buildScheduleTools(context(fakePort()));
    const summaryOf = (name: string, input: unknown) =>
      getGatedToolMetadata(tools[name])?.summarize(input);
    expect(
      summaryOf('create_schedule', { title: 'Morning digest', cron: '0 9 * * *' })
    ).toMatchObject({ target: 'schedule:new', riskProfile: 'medium' });
    expect(summaryOf('delete_schedule', { scheduleId: 'schedule-9' })).toMatchObject({
      target: 'schedule:schedule-9',
    });
    expect(
      summaryOf('set_schedule_enabled', { scheduleId: 'schedule-9', enabled: false })
    ).toMatchObject({ target: 'schedule:schedule-9' });
    expect(summaryOf('update_schedule', { scheduleId: 'schedule-9', title: 'X' })).toMatchObject({
      target: 'schedule:schedule-9',
      riskProfile: 'medium',
    });
    // The prompt never reaches a card, however it is passed.
    const summary = summaryOf('create_schedule', {
      title: 'Digest',
      cron: '0 9 * * *',
      prompt: 'SECRET INSTRUCTIONS',
    });
    expect(JSON.stringify(summary)).not.toContain('SECRET');
  });

  it('shows an update as WHAT CHANGES: old → new from the stored row, never the prompt', () => {
    // The old halves come from the routine's own stored row — trusted state,
    // not model input — so an "edit routine" card can never be approved blind.
    const port = fakePort([scheduleDef()]);
    const tools = buildScheduleTools(context(port));
    const summaryOf = (input: unknown) =>
      getGatedToolMetadata(tools.update_schedule)?.summarize(input);

    const cadence = summaryOf({ scheduleId: 'schedule-1', cron: '*/5 * * * *' });
    expect(cadence?.question).toContain('Morning digest');
    // Old cadence and new, both in words, both marked with the clock they are
    // read on — this routine is defined in UTC and the reader is in Karachi.
    expect(cadence?.redactedArgs).toMatchObject({
      cadence: 'Every day at 9:00 AM, UTC → Every 5 minutes, UTC',
    });

    const renamed = summaryOf({ scheduleId: 'schedule-1', title: 'Evening digest' });
    expect(renamed?.redactedArgs).toMatchObject({ routine: 'Morning digest → Evening digest' });

    // A ROUTINE ID IS NOT A NAME. The card used to carry one as a row labelled
    // "Routine", which told the reader nothing they could act on (DS-05).
    expect(JSON.stringify(cadence?.redactedArgs)).not.toContain('schedule-1');

    // A prompt rewrite is NAMED on the card, in the card's own words — the
    // model-written text itself never reaches a consent surface.
    const reworded = summaryOf({ scheduleId: 'schedule-1', prompt: 'SECRET INSTRUCTIONS' });
    expect(JSON.stringify(reworded)).not.toContain('SECRET');
    expect(reworded?.redactedArgs).toHaveProperty('instructions');
  });

  it('puts the cadence on the card in words, and names another clock when it is one', () => {
    const tools = buildScheduleTools(context(fakePort()));
    const summaryOf = (input: unknown) =>
      getGatedToolMetadata(tools.create_schedule)?.summarize(input);
    // On the reader's own clock there is nothing to mark, and marking it with
    // an IANA id only asked them to translate `Asia/Karachi` for themselves.
    expect(summaryOf({ title: 'Digest', cron: '0 7 * * *' })?.redactedArgs).toEqual({
      routine: 'Digest',
      cadence: 'Every day at 7:00 AM',
    });
    // In another zone it is a different 7:00, and the card has to say so — in
    // the words a person has, not in the id the machine has.
    expect(
      summaryOf({ title: 'Digest', cron: '0 7 * * *', timeZone: 'America/New_York' })?.redactedArgs
    ).toEqual({ routine: 'Digest', cadence: 'Every day at 7:00 AM, New York time' });
  });

  /**
   * THE OTHER MACHINE NUMBER ON THE CARD (D-98, the cron rule applied again).
   *
   * A rate cap read "at most 3 runs per 3600000 ms" — the same leak as the cron
   * expression beside it, on the same surface, in the same file. The window is
   * said in a unit a person uses, and a window no whole unit divides keeps its
   * number rather than being rounded into a cap the routine does not have.
   */
  it('says a rate cap in days, hours and minutes, never in milliseconds', () => {
    const port = fakePort([scheduleDef({ rateCap: { maxRuns: 2, windowMs: 3_600_000 } })]);
    const tools = buildScheduleTools(context(port));
    const cap = (rateCap: unknown): unknown =>
      (
        getGatedToolMetadata(tools.update_schedule)?.summarize({
          scheduleId: 'schedule-1',
          rateCap,
        })?.redactedArgs as Record<string, unknown> | undefined
      )?.rateCap;

    // The old half comes from the stored row, so it is read in words too.
    expect(cap({ maxRuns: 3, windowMs: 86_400_000 })).toBe(
      'at most 2 runs an hour → at most 3 runs a day'
    );
    expect(cap({ maxRuns: 1, windowMs: 1_800_000 })).toBe(
      'at most 2 runs an hour → at most 1 run every 30 minutes'
    );
    expect(cap({ maxRuns: 4, windowMs: 7_200_000 })).toBe(
      'at most 2 runs an hour → at most 4 runs every 2 hours'
    );
    expect(cap({ maxRuns: 3, windowMs: 90_000 })).toBe(
      'at most 2 runs an hour → at most 3 runs every 90 seconds'
    );
    expect(cap(null)).toBe('at most 2 runs an hour → none');
    // The last resort, and only there: a literal a reader can look up beats a
    // rounded sentence that is false.
    expect(cap({ maxRuns: 3, windowMs: 1234 })).toBe(
      'at most 2 runs an hour → at most 3 runs per 1234 ms'
    );
  });

  /**
   * The guard the routines surface has, on the surface that matters most: a
   * consent card is the one thing a person is REQUIRED to read, and it was
   * printing `Cron: 0 30 9 * * *` at them (WS-15).
   */
  it('never prints a cron expression on a card for a cadence it can say', () => {
    const tools = buildScheduleTools(context(fakePort([scheduleDef()])));
    for (const cron of ['*/5 * * * *', '0 * * * *', '0 9 * * 1-5', '0 8 1 * *', '0 */6 * * *']) {
      for (const tool of ['create_schedule', 'update_schedule'] as const) {
        const args = getGatedToolMetadata(tools[tool])?.summarize({
          scheduleId: 'schedule-1',
          title: 'Digest',
          cron,
        })?.redactedArgs;
        expect([cron, JSON.stringify(args)]).toEqual([cron, expect.not.stringMatching(/[*\\/]/u)]);
      }
    }
  });
});

describe('self-only boundary', () => {
  it('lists only the calling agent’s routines', async () => {
    const port = fakePort([
      scheduleDef({ id: 'schedule-mine' }),
      scheduleDef({ id: 'schedule-theirs', agentId: 'agent-other' }),
    ]);
    const result = await run(buildScheduleTools(context(port)), 'list_schedules', {});
    expect(result).toMatchObject({ ok: true });
    expect((result as { schedules: { id: string }[] }).schedules.map((row) => row.id)).toEqual([
      'schedule-mine',
    ]);
  });

  it('treats a REMOVED routine as one that never existed', async () => {
    // The store keeps a removed routine's row so its chat posts can still be
    // given its name. It is not a routine the agent can see or act on.
    const port = fakePort([
      scheduleDef({ id: 'schedule-mine' }),
      scheduleDef({ id: 'schedule-gone', deletedAt: '2026-08-31T10:00:00.000Z' }),
    ]);
    const tools = buildScheduleTools(context(port));
    const listed = await run(tools, 'list_schedules', {});
    expect((listed as { schedules: { id: string }[] }).schedules.map((row) => row.id)).toEqual([
      'schedule-mine',
    ]);
    const removed = await run(tools, 'delete_schedule', { scheduleId: 'schedule-gone' });
    const unknown = await run(tools, 'delete_schedule', { scheduleId: 'schedule-nope' });
    expect(removed).toEqual(unknown);
  });

  it('refuses another agent’s routine with the SAME sentence as an unknown id', async () => {
    const port = fakePort([scheduleDef({ id: 'schedule-theirs', agentId: 'agent-other' })]);
    const tools = buildScheduleTools(context(port));
    const foreign = await run(tools, 'delete_schedule', { scheduleId: 'schedule-theirs' });
    const unknown = await run(tools, 'delete_schedule', { scheduleId: 'schedule-nope' });
    expect(foreign).toEqual(unknown);
    expect(foreign).toMatchObject({ ok: false, deleted: false });
    // Nothing was deleted: the boundary held.
    expect(port.rows).toHaveLength(1);
    const toggled = await run(tools, 'set_schedule_enabled', {
      scheduleId: 'schedule-theirs',
      enabled: false,
    });
    expect(toggled).toMatchObject({ ok: false, changed: false });
    expect(port.rows[0]?.enabled).toBe(true);
    // The edit tool holds the same line with the same no-oracle sentence.
    const editedForeign = await run(tools, 'update_schedule', {
      scheduleId: 'schedule-theirs',
      title: 'Hijacked',
    });
    const editedUnknown = await run(tools, 'update_schedule', {
      scheduleId: 'schedule-nope',
      title: 'Hijacked',
    });
    expect(editedForeign).toEqual(editedUnknown);
    expect(editedForeign).toMatchObject({ ok: false, updated: false });
    expect(port.rows[0]?.title).not.toBe('Hijacked');
  });

  it('refuses every tool when the run has no resolvable owner', async () => {
    const port = fakePort([scheduleDef()]);
    const tools = buildScheduleTools(context(port, null));
    expect(
      await run(tools, 'create_schedule', { title: 'X', cron: '0 9 * * *', prompt: 'Do.' })
    ).toMatchObject({ ok: false, created: false });
    expect(await run(tools, 'list_schedules', {})).toMatchObject({ ok: false, schedules: [] });
    expect(
      await run(tools, 'set_schedule_enabled', { scheduleId: 'schedule-1', enabled: false })
    ).toMatchObject({ ok: false, changed: false });
    expect(await run(tools, 'delete_schedule', { scheduleId: 'schedule-1' })).toMatchObject({
      ok: false,
      deleted: false,
    });
    expect(
      await run(tools, 'update_schedule', { scheduleId: 'schedule-1', title: 'X' })
    ).toMatchObject({ ok: false, updated: false });
    expect(port.rows).toHaveLength(1);
    expect(port.rows[0]?.title).toBe('Morning digest');
  });
});

describe('editing in place', () => {
  it('changes only the fields named and answers with the updated routine', async () => {
    const port = fakePort([scheduleDef()]);
    const result = await run(buildScheduleTools(context(port)), 'update_schedule', {
      scheduleId: 'schedule-1',
      cron: '*/5 * * * *',
    });
    expect(result).toMatchObject({
      ok: true,
      updated: true,
      schedule: { id: 'schedule-1', cron: '*/5 * * * *' },
    });
    // Everything unnamed keeps its stored value — the whole point of an edit.
    expect(port.rows[0]).toMatchObject({
      id: 'schedule-1',
      title: 'Morning digest',
      prompt: 'Summarize the inbox.',
      timeZone: 'UTC',
    });
  });

  it('refuses a call that names nothing to change, without touching the store', async () => {
    const port = fakePort([scheduleDef()]);
    const result = await run(buildScheduleTools(context(port)), 'update_schedule', {
      scheduleId: 'schedule-1',
    });
    expect(result).toMatchObject({ ok: false, updated: false });
    expect((result as { note: string }).note).toContain('no fields to change');
  });

  it('probes a cadence edit as the PAIR it will run under, falling back to the row', async () => {
    const probed: [string, string][] = [];
    const port = fakePort([scheduleDef({ cron: '0 9 * * *', timeZone: 'Europe/Berlin' })]);
    const tools = buildScheduleTools(
      context(port, OWNER, {
        cadenceReachable: (cron, timeZone) => {
          probed.push([cron, timeZone]);
          return true;
        },
      })
    );
    // Only the zone moves: the probe must still see the row's cron under it.
    await run(tools, 'update_schedule', { scheduleId: 'schedule-1', timeZone: 'America/New_York' });
    expect(probed).toEqual([['0 9 * * *', 'America/New_York']]);
    // A title-only edit touches no cadence and must not probe at all.
    await run(tools, 'update_schedule', { scheduleId: 'schedule-1', title: 'Renamed' });
    expect(probed).toHaveLength(1);
  });

  it('refuses a never-firing edited cadence as a named, fixable problem', async () => {
    const port = fakePort([scheduleDef()]);
    const result = await run(
      buildScheduleTools(context(port, OWNER, { cadenceReachable: () => false })),
      'update_schedule',
      { scheduleId: 'schedule-1', cron: '0 9 31 2 *' }
    );
    expect(result).toMatchObject({ ok: false, updated: false });
    const problems = (result as { problems: string[] }).problems;
    expect(problems.some((problem) => problem.includes('never fire'))).toBe(true);
    expect(port.rows[0]?.cron).toBe('0 9 * * *');
  });

  it('folds the edit/delete race into the unknown-id sentence, never a stack', async () => {
    const throwing: AgentSchedulesPort = {
      ...fakePort([scheduleDef()]),
      updateSchedule() {
        throw new Error('Schedule was not found');
      },
    };
    const result = await run(buildScheduleTools(context(throwing)), 'update_schedule', {
      scheduleId: 'schedule-1',
      title: 'Renamed',
    });
    expect(result).toMatchObject({ ok: false, updated: false });
    expect((result as { note: string }).note).toContain('no routine with that id');
    expect(JSON.stringify(result)).not.toContain('stack');
  });
});

describe('one-off routines', () => {
  it('creates a routine that happens ONCE, and tells the model both shapes', async () => {
    const port = fakePort();
    const tools = buildScheduleTools(context(port));
    const result = await run(tools, 'create_schedule', {
      title: 'Drink water',
      runAt: '2026-09-04T19:45:00+05:00',
      prompt: 'Remind the user to drink water.',
    });

    expect(result).toMatchObject({ ok: true, created: true });
    expect(port.created[0]?.runAt).toBe('2026-09-04T14:45:00.000Z');
    expect(port.created[0]?.cron).toBeUndefined();
    // The description is what the model reads BEFORE it guesses. It has to
    // carry the one-off shape, where the clock is, and the promise it must never
    // make. It no longer claims the model has not been told the time: the
    // per-turn system prompt states it, and two pieces of copy disagreeing about
    // that is how the model ends up calling a tool it does not need.
    const description = String((tools.create_schedule as { description?: unknown }).description);
    expect(description).toContain('exactly one of cron and runAt');
    expect(description).toContain('Your instructions state the current date and time');
    expect(description).not.toContain('NOT told what time it is');
    expect(description).toMatch(/CANNOT delete or pause a DIFFERENT routine without asking/u);
  });

  it('answers the host clock and zone from the LIST tool, where a moving fact belongs', async () => {
    const result = await run(buildScheduleTools(context(fakePort())), 'list_schedules', {});

    expect(result).toMatchObject({ ok: true, now: HOST_NOW, timeZone: HOST_ZONE });
  });

  it('keeps the tool DEFINITIONS still while the clock moves', async () => {
    // The bug this pins cost a whole build. A turn's tool definitions are
    // fingerprinted into its durable checkpoint, and a resume re-builds the set
    // and re-hashes it: a description carrying `new Date()` hashes differently
    // every time, so every approval resume was refused as "the tools changed"
    // and died with the opaque boundary error — no file, no footprint. The
    // clock belongs in a RESULT, never in a definition.
    const earlier = buildScheduleTools(context(fakePort(), OWNER, { now: () => HOST_NOW }));
    const later = buildScheduleTools(
      context(fakePort(), OWNER, { now: () => '2027-03-01T09:13:44.000Z' })
    );

    expect(await fingerprintTools(later)).toBe(await fingerprintTools(earlier));
  });

  it('refuses both shapes at once, neither shape, and a moment already gone', async () => {
    const tools = buildScheduleTools(context(fakePort()));
    const base = { title: 'Drink water', prompt: 'Remind the user.' };
    const both = await run(tools, 'create_schedule', {
      ...base,
      cron: '*/5 * * * *',
      runAt: '2026-09-04T19:45:00+05:00',
    });
    const neither = await run(tools, 'create_schedule', base);
    const past = await run(tools, 'create_schedule', { ...base, runAt: '2020-01-01T00:00:00Z' });

    expect(both).toMatchObject({ ok: false, created: false });
    expect((both as { problems: string[] }).problems[0]).toMatch(/not both/iu);
    expect((neither as { problems: string[] }).problems[0]).toMatch(/either/iu);
    expect((past as { problems: string[] }).problems[0]).toMatch(/already gone by/iu);
    // …and the refusal says WHAT time it is, so the retry is not a second guess.
    expect((past as { problems: string[] }).problems[0]).toContain(HOST_NOW);
  });

  it('asks for a ONE-TIME REMINDER on the card, not a repeating timetable', () => {
    const tools = buildScheduleTools(context(fakePort()));
    const summary = getGatedToolMetadata(tools.create_schedule)?.summarize({
      title: 'Drink water',
      runAt: '2026-09-04T19:45:00+05:00',
      prompt: 'Remind the user.',
    });

    expect(summary?.question).toBe(
      'Let this agent set a one-time reminder, “Drink water”, for 7:45 PM today?'
    );
    expect(summary?.redactedArgs).toMatchObject({ when: '7:45 PM today' });
  });

  it('reads a move BETWEEN shapes on the edit card, in both directions', () => {
    // The card is the only place the reader learns what an allow does. An edit
    // that only names `runAt` moved nothing on it — "Only what is shown here
    // changes", showing nothing — and a one-off's own current shape printed as
    // "null (Asia/Karachi)", because the old half read `cron` and a one-off has
    // none.
    const repeating = scheduleDef({
      id: 'schedule-brief',
      title: 'Daily brief',
      cron: '0 9 * * *',
      timeZone: HOST_ZONE,
    });
    const once = scheduleDef({
      id: 'schedule-water',
      title: 'Water reminder',
      cron: null,
      runAt: '2026-09-04T14:45:00.000Z',
      timeZone: HOST_ZONE,
    });
    const tools = buildScheduleTools(context(fakePort([repeating, once])));
    const card = (input: Record<string, unknown>) =>
      getGatedToolMetadata(tools.update_schedule)?.summarize(input)?.redactedArgs as
        | Record<string, unknown>
        | undefined;

    expect(
      card({ scheduleId: 'schedule-brief', runAt: '2026-09-04T19:45:00+05:00' })?.cadence
    ).toBe('Every day at 9:00 AM → once at 7:45 PM today');
    expect(card({ scheduleId: 'schedule-water', cron: '0 9 * * *' })?.cadence).toBe(
      'once at 7:45 PM today → Every day at 9:00 AM'
    );
  });

  it('names the routine on the delete card', () => {
    const port = fakePort([scheduleDef({ id: 'schedule-water', title: 'Water reminder' })]);
    const tools = buildScheduleTools(context(port));
    const summary = getGatedToolMetadata(tools.delete_schedule)?.summarize({
      scheduleId: 'schedule-water',
    });

    // "One of its own routines" left the reader approving a deletion they had
    // no way to identify.
    expect(summary?.question).toBe(
      'Let this agent delete its routine “Water reminder”? The routine stops for good; past results are kept.'
    );
    // The question is the whole card: a row repeating the name would be noise
    // and a row carrying the id would be a hash nobody can act on.
    expect(summary?.redactedArgs).toEqual({});
  });

  it('names the routine on the pause card too, not just the one it deletes', () => {
    const port = fakePort([scheduleDef({ id: 'schedule-water', title: 'Water reminder' })]);
    const tools = buildScheduleTools(context(port));
    const card = (input: Record<string, unknown>) =>
      getGatedToolMetadata(tools.set_schedule_enabled)?.summarize(input);

    expect(card({ scheduleId: 'schedule-water', enabled: false })?.question).toBe(
      'Let this agent pause its routine “Water reminder”?'
    );
    expect(card({ scheduleId: 'schedule-water', enabled: true })?.question).toBe(
      'Let this agent resume its routine “Water reminder”?'
    );
    expect(card({ scheduleId: 'schedule-water', enabled: false })?.redactedArgs).toEqual({});
    // A routine this agent does not own has no name to show, and the card falls
    // back to the sentence it always had rather than to the id.
    expect(card({ scheduleId: 'schedule-nope', enabled: false })?.question).toBe(
      'Let this agent pause one of its own routines?'
    );
  });
});

describe('the create ceiling', () => {
  it(`refuses the ${MAX_SCHEDULES_PER_AGENT + 1}th routine honestly, counting the caller only`, async () => {
    const mine = Array.from({ length: MAX_SCHEDULES_PER_AGENT }, (_, index) =>
      scheduleDef({ id: `schedule-mine-${index}` })
    );
    // Another agent's routines do not count against this agent's ceiling.
    const port = fakePort([
      ...mine,
      scheduleDef({ id: 'schedule-theirs', agentId: 'agent-other' }),
    ]);
    const result = await run(buildScheduleTools(context(port)), 'create_schedule', {
      title: 'One more',
      cron: '0 9 * * *',
      prompt: 'Do the thing.',
    });
    expect(result).toMatchObject({ ok: false, created: false });
    expect((result as { note: string }).note).toContain(`${MAX_SCHEDULES_PER_AGENT}`);
    expect(port.rows).toHaveLength(MAX_SCHEDULES_PER_AGENT + 1);
  });
});

describe('validation friendliness', () => {
  it('turns a bad cron into a named, corrective problem — never a thrown error', async () => {
    const port = fakePort();
    const result = await run(buildScheduleTools(context(port)), 'create_schedule', {
      title: 'Broken',
      cron: 'every 5 minutes',
      prompt: 'Do the thing.',
    });
    expect(result).toMatchObject({ ok: false, created: false });
    const problems = (result as { problems: string[] }).problems;
    expect(problems.some((problem) => problem.includes('five-field'))).toBe(true);
    expect(port.rows).toHaveLength(0);
  });

  it('turns a bad time zone into a named problem with real examples', async () => {
    const result = await run(buildScheduleTools(context(fakePort())), 'create_schedule', {
      title: 'Broken zone',
      cron: '0 9 * * *',
      prompt: 'Do the thing.',
      timeZone: 'Mars/Olympus',
    });
    expect(result).toMatchObject({ ok: false, created: false });
    const problems = (result as { problems: string[] }).problems;
    expect(problems.some((problem) => problem.includes('IANA'))).toBe(true);
  });

  it('fills the host zone when the model omits timeZone, never UTC', async () => {
    const port = fakePort();
    const result = await run(buildScheduleTools(context(port)), 'create_schedule', {
      title: 'Morning check',
      cron: '30 7 * * 1-5',
      prompt: 'Check the inbox.',
    });
    expect(result).toMatchObject({ ok: true, created: true });
    // "Weekdays at 7:30" means the user's 7:30 — the dialog's own default.
    expect(port.rows[0]?.timeZone).toBe(HOST_ZONE);
  });

  it('refuses a never-firing cadence as a named, fixable problem', async () => {
    const port = fakePort();
    const result = await run(
      buildScheduleTools(context(port, OWNER, { cadenceReachable: () => false })),
      'create_schedule',
      // Five-field-valid; February 31st never comes. The schema passes it, so
      // only the occurrence probe can catch it before the store throws.
      { title: 'Never', cron: '0 9 31 2 *', prompt: 'Wait forever.' }
    );
    expect(result).toMatchObject({ ok: false, created: false });
    const problems = (result as { problems: string[] }).problems;
    expect(problems.some((problem) => problem.includes('never fire'))).toBe(true);
    expect(port.rows).toHaveLength(0);
  });

  it('folds a store throw on the toggle/delete race into the unknown-id sentence', async () => {
    // The real store THROWS not_found when the whole arrangement vanished
    // between the ownership check and the write (a concurrent delete from the
    // Routines panel); the model must get the designed sentence, not a stack.
    const seed = [scheduleDef({ id: 'schedule-1' })];
    const throwing: AgentSchedulesPort = {
      ...fakePort(seed),
      setEnabled() {
        throw new Error('Automation was not found');
      },
      delete() {
        throw new Error('Automation was not found');
      },
    };
    const tools = buildScheduleTools(context(throwing));
    const toggled = await run(tools, 'set_schedule_enabled', {
      scheduleId: 'schedule-1',
      enabled: false,
    });
    expect(toggled).toMatchObject({ ok: false, changed: false });
    expect(JSON.stringify(toggled)).not.toContain('stack');
    const deleted = await run(tools, 'delete_schedule', { scheduleId: 'schedule-1' });
    expect(deleted).toMatchObject({ ok: false, deleted: false });
    expect((deleted as { note: string }).note).toContain('no routine with that id');
  });

  it('answers a throwing store with a plain sentence, not a stack trace', async () => {
    const throwing: AgentSchedulesPort = {
      ...fakePort(),
      createSchedule() {
        throw new Error('SQLITE_CONSTRAINT: something internal');
      },
    };
    const result = await run(buildScheduleTools(context(throwing)), 'create_schedule', {
      title: 'Doomed',
      cron: '0 9 * * *',
      prompt: 'Do the thing.',
    });
    expect(result).toMatchObject({ ok: false, created: false });
    expect(JSON.stringify(result)).not.toContain('SQLITE');
  });
});
