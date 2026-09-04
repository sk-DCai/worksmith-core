// The routine family's contract pins: gate metadata (the lines that keep the
// tools reachable and honestly classified), the self-only boundary, the create
// ceiling, and validation friendliness. The round trip against the REAL
// AutomationStore lives beside the composition (apps/desktop, where the db
// package is a dependency); these tests pin the tool layer's own promises over
// an in-memory port.

import type { ScheduleDef } from '@worksmith/protocol';
import type { Tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import { buildScheduleTools, MAX_SCHEDULES_PER_AGENT } from '../schedule-tools.js';
import type { AgentSchedulesPort, AgentSchedulesToolContext } from '../schedules-port.js';

const OWNER = { agentId: 'agent-atlas' };

/** The harness's stand-in for the host machine's zone. */
const HOST_ZONE = 'Asia/Karachi';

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
  ...overrides,
});

/** In-memory stand-in for `AutomationStore`, wide like the real one. */
function fakePort(seed: readonly ScheduleDef[] = []): AgentSchedulesPort & {
  rows: ScheduleDef[];
} {
  const rows = [...seed];
  return {
    rows,
    createSchedule(input) {
      const created = scheduleDef({
        id: `schedule-${rows.length + 1}`,
        agentId: input.agentId,
        projectId: input.projectId,
        title: input.title,
        cron: input.cron,
        prompt: input.prompt,
        timeZone: input.timeZone,
        executionMode: input.executionMode,
        enabled: input.enabled,
      });
      rows.push(created);
      return created;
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
    // Old cadence, new cadence, and the zone it will be read in.
    expect(cadence?.redactedArgs).toMatchObject({
      cadence: '0 9 * * * (UTC) → */5 * * * * (UTC)',
    });

    const renamed = summaryOf({ scheduleId: 'schedule-1', title: 'Evening digest' });
    expect(renamed?.redactedArgs).toMatchObject({ title: 'Morning digest → Evening digest' });

    // A prompt rewrite is NAMED on the card, in the card's own words — the
    // model-written text itself never reaches a consent surface.
    const reworded = summaryOf({ scheduleId: 'schedule-1', prompt: 'SECRET INSTRUCTIONS' });
    expect(JSON.stringify(reworded)).not.toContain('SECRET');
    expect(reworded?.redactedArgs).toHaveProperty('instructions');
  });

  it('shows the zone the cadence will be read in — the call’s own, else the host default', () => {
    const tools = buildScheduleTools(context(fakePort()));
    const summaryOf = (input: unknown) =>
      getGatedToolMetadata(tools.create_schedule)?.summarize(input);
    // A cadence without its zone would let the user approve "0 7 * * *"
    // believing it means their 7:00.
    expect(summaryOf({ title: 'Digest', cron: '0 7 * * *' })?.redactedArgs).toMatchObject({
      timeZone: HOST_ZONE,
    });
    expect(
      summaryOf({ title: 'Digest', cron: '0 7 * * *', timeZone: 'America/New_York' })?.redactedArgs
    ).toMatchObject({ timeZone: 'America/New_York' });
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
