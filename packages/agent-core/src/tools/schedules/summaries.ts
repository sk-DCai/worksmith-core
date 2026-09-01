// The approval cards for an agent managing its own routines.
//
// Same rules as every other card (w3-design.md §D8/§E): banned-vocabulary-clean
// copy, no raw tool id, and the model never authors the sentence. The one fact
// each card must carry is the one a reader would otherwise miss — that a
// routine RUNS ON ITS OWN later, with nobody watching. "Create a schedule" can
// read like writing a calendar entry; what the user is actually consenting to
// is future unattended model runs, so the create card says so in those words.
//
// The routine's PROMPT is deliberately absent from every card, on the a2a
// body's reasoning: it is model-written prose of up to sixty-four thousand
// characters, a consent surface is not a payload viewer, and prose is free to
// contain a sentence aimed at whoever is reading the card. The title is echoed
// only after the same bounding and flattening every other echoed name gets.

import { echoToolArgument } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { SCHEDULE_CREATE_TARGET, SCHEDULE_LIST_TARGET, scheduleTarget } from './permission-keys.js';

/**
 * Same bound as the capability card's echoed name: a routine title is a label,
 * not a paragraph, and anything longer is prose on a consent surface.
 */
const MAX_ECHOED_TITLE_CHARS = 48;

/** A cron expression is short by construction; this bound only flattens abuse. */
const MAX_ECHOED_CRON_CHARS = 48;

/** IANA zone ids top out around 30 chars; the bound only flattens abuse. */
const MAX_ECHOED_ZONE_CHARS = 48;

/** Ids are generated `schedule-<hash>` strings; the bound is belt-and-braces. */
const MAX_ECHOED_ID_CHARS = 64;

/** The `create_schedule` input the card needs, read defensively. */
interface CreateSummaryInput {
  readonly title?: unknown;
  readonly cron?: unknown;
  readonly timeZone?: unknown;
}

/** The set-enabled / delete input the cards need, read defensively. */
interface AddressedSummaryInput {
  readonly scheduleId?: unknown;
  readonly enabled?: unknown;
}

const asRecord = (input: unknown): Record<string, unknown> =>
  typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};

/**
 * The card for enrolling a new routine.
 *
 * `medium`, argued to the middle the way `message_agent` and `spawn_subagent`
 * were: nothing leaves this machine and no third party is told anything, so it
 * is below the `high` of a command or an app call — but each future run spends
 * a model turn and can reach every folder this agent was granted, which is more
 * than a `low` read.
 */
export function summarizeScheduleCreate(input: unknown, defaultTimeZone: string): ToolSummary {
  const source = asRecord(input) as CreateSummaryInput;
  const title = echoToolArgument(source.title, MAX_ECHOED_TITLE_CHARS);
  const cron = echoToolArgument(source.cron, MAX_ECHOED_CRON_CHARS);
  // The zone the routine will actually be read in: the call's own, or the host
  // default the execute path fills. A cadence shown without its zone would let
  // the user approve "0 7 * * *" believing it means their 7:00.
  const timeZone = echoToolArgument(source.timeZone, MAX_ECHOED_ZONE_CHARS) ?? defaultTimeZone;
  return {
    question:
      title === null
        ? 'Let this agent set up a routine for itself? It will run on its own, on a repeating timetable, with nobody watching.'
        : `Let this agent set up the routine “${title}” for itself? It will run on its own, on a repeating timetable, with nobody watching.`,
    // Title, cadence and zone, never the prompt. See the head-of-file note.
    redactedArgs: {
      ...(title === null ? {} : { title }),
      ...(cron === null ? {} : { cron }),
      timeZone,
    },
    riskProfile: 'medium',
    target: SCHEDULE_CREATE_TARGET,
  };
}

/**
 * The card for reading the agent's own routines. Reaches nothing and changes
 * nothing, so the compiled ruleset allows it and this is rendered only where a
 * rule turned the read into a question — it exists because a gated tool with no
 * summary falls back to the runtime's generic sentence, which says nothing.
 */
export function summarizeScheduleList(): ToolSummary {
  return {
    question: 'Let this agent look at the routines it already has?',
    redactedArgs: {},
    riskProfile: 'low',
    target: SCHEDULE_LIST_TARGET,
  };
}

/** The card for pausing or resuming one routine, addressed by its id. */
export function summarizeScheduleSetEnabled(input: unknown): ToolSummary {
  const source = asRecord(input) as AddressedSummaryInput;
  const id = echoToolArgument(source.scheduleId, MAX_ECHOED_ID_CHARS);
  // A non-boolean flag falls back to the pause wording: the store will refuse
  // the call anyway, and "pause" is the direction that removes work rather than
  // adding it, so the card can never understate what an allow would do.
  const act = source.enabled === true ? 'resume' : 'pause';
  return {
    question: `Let this agent ${act} one of its own routines?`,
    redactedArgs: id === null ? {} : { scheduleId: id },
    riskProfile: 'medium',
    target: id === null ? undefined : scheduleTarget(id),
  };
}

/** The card for permanently removing one routine, addressed by its id. */
export function summarizeScheduleDelete(input: unknown): ToolSummary {
  const source = asRecord(input) as AddressedSummaryInput;
  const id = echoToolArgument(source.scheduleId, MAX_ECHOED_ID_CHARS);
  return {
    question:
      'Let this agent delete one of its own routines? The routine stops for good; past results are kept.',
    redactedArgs: id === null ? {} : { scheduleId: id },
    riskProfile: 'medium',
    target: id === null ? undefined : scheduleTarget(id),
  };
}
