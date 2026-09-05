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

import { describeCadence, type ScheduleDef, timeZoneInWords } from '@worksmith/protocol';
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

/**
 * WHOSE CLOCK THE CARD IS ON, when it is not the reader's.
 *
 * A cadence shown without its zone would let the user approve a 7:00 believing
 * it is theirs — but the zone is only ever news when it DIFFERS from the host's,
 * and printing `(America/New_York)` as a row asked the reader to translate an
 * IANA id (DS-05). Silent on the reader's own clock; a place name otherwise.
 */
const withZone = (line: string, timeZone: string, readerTimeZone: string): string => {
  const zone = timeZoneInWords(timeZone, readerTimeZone);
  return zone === null ? line : `${line}, ${zone}`;
};

/** The `create_schedule` input the card needs, read defensively. */
interface CreateSummaryInput {
  readonly title?: unknown;
  readonly cron?: unknown;
  readonly runAt?: unknown;
  readonly timeZone?: unknown;
}

/**
 * A one-off's moment, as the reader's own clock reads it: "7:45 PM today",
 * "8:00 AM tomorrow", or "7:45 PM on Sep 6".
 *
 * The card's whole job is to say WHAT is being consented to, and an ISO
 * timestamp says it in a vocabulary the reader does not have. Null when the
 * moment cannot be read, so the caller falls back to its generic sentence
 * rather than putting a broken date on a consent surface.
 */
export function describeMoment(runAt: unknown, timeZone: string, now: string): string | null {
  if (typeof runAt !== 'string') return null;
  const moment = Date.parse(runAt);
  if (!Number.isFinite(moment)) return null;
  const dayIn = (instant: number): string => {
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(instant);
    } catch {
      return '';
    }
  };
  const clock = ((): string => {
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: 'numeric',
        minute: '2-digit',
      }).format(moment);
    } catch {
      return '';
    }
  })();
  if (clock.length === 0) return null;
  const today = Date.parse(now);
  const day = dayIn(moment);
  if (day.length === 0) return clock;
  if (Number.isFinite(today) && day === dayIn(today)) return `${clock} today`;
  if (Number.isFinite(today) && day === dayIn(today + 86_400_000)) return `${clock} tomorrow`;
  let onDate = '';
  try {
    onDate = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(
      moment
    );
  } catch {
    return clock;
  }
  return `${clock} on ${onDate}`;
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
export function summarizeScheduleCreate(
  input: unknown,
  defaultTimeZone: string,
  now: string
): ToolSummary {
  const source = asRecord(input) as CreateSummaryInput;
  const title = echoToolArgument(source.title, MAX_ECHOED_TITLE_CHARS);
  const cron = echoToolArgument(source.cron, MAX_ECHOED_CRON_CHARS);
  // The zone the routine will actually be read in: the call's own, or the host
  // default the execute path fills.
  const timeZone = echoToolArgument(source.timeZone, MAX_ECHOED_ZONE_CHARS) ?? defaultTimeZone;
  // A ONE-OFF is a different thing to consent to, and the old sentence said the
  // opposite of what it does: "a repeating timetable, with nobody watching" in
  // front of a single reminder is a card the reader cannot answer honestly.
  const moment = describeMoment(source.runAt, timeZone, now);
  if (moment !== null) {
    return {
      question:
        title === null
          ? `Let this agent set a one-time reminder for ${moment}?`
          : `Let this agent set a one-time reminder, “${title}”, for ${moment}?`,
      redactedArgs: {
        ...(title === null ? {} : { routine: title }),
        when: withZone(moment, timeZone, defaultTimeZone),
      },
      riskProfile: 'medium',
      target: SCHEDULE_CREATE_TARGET,
    };
  }
  return {
    question:
      title === null
        ? 'Let this agent set up a routine for itself? It will run on its own, on a repeating timetable, with nobody watching.'
        : `Let this agent set up the routine “${title}” for itself? It will run on its own, on a repeating timetable, with nobody watching.`,
    // Name and cadence, never the prompt. See the head-of-file note. The
    // cadence is `describeCadence`'s sentence, the same one the routine's own
    // row will read back — the card used to print the expression (WS-15).
    redactedArgs: {
      ...(title === null ? {} : { routine: title }),
      ...(cron === null
        ? {}
        : { cadence: withZone(describeCadence(cron), timeZone, defaultTimeZone) }),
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

/** The `update_schedule` input the card needs, read defensively. */
interface UpdateSummaryInput {
  readonly scheduleId?: unknown;
  readonly title?: unknown;
  readonly cron?: unknown;
  /** The other shape a routine can move to — see {@link summarizeScheduleUpdate}. */
  readonly runAt?: unknown;
  readonly prompt?: unknown;
  readonly timeZone?: unknown;
  readonly rateCap?: unknown;
}

/** `“old” → “new”`, or just the new value when the old one is unknown. */
const changeLine = (before: string | null, after: string): string =>
  before === null || before === after ? after : `${before} → ${after}`;

/**
 * The units a rate-cap window is read in, largest first: 3,600,000 ms is "an
 * hour", not "60 minutes".
 */
const WINDOW_UNITS = [
  { ms: 86_400_000, one: 'a day', many: 'days' },
  { ms: 3_600_000, one: 'an hour', many: 'hours' },
  { ms: 60_000, one: 'a minute', many: 'minutes' },
  { ms: 1_000, one: 'a second', many: 'seconds' },
] as const;

/**
 * How long a cap's window is, in a unit a person uses — or `null` when no whole
 * unit divides it exactly, which is the caller's cue to keep the number.
 *
 * The bound is deliberate: this reads MODEL INPUT on the update card, so a
 * window that is negative, fractional or absurd must fall through rather than
 * be dressed up as a sentence.
 */
const windowInWords = (windowMs: number): string | null => {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) return null;
  for (const unit of WINDOW_UNITS) {
    if (windowMs % unit.ms !== 0) continue;
    const count = windowMs / unit.ms;
    return count === 1 ? unit.one : `every ${String(count)} ${unit.many}`;
  }
  return null;
};

/**
 * A rate cap, spelled the way a person would read it: "at most 3 runs an hour".
 *
 * It used to end in `per 3600000 ms` — a machine number on the one surface a
 * person is REQUIRED to read, which is the same leak as the cron expression
 * this file stopped printing beside it (DS-05, D-98). The millisecond form
 * survives only as the last resort, for a window no whole unit divides, on the
 * cadence rule the rest of this change is built on: better a literal the reader
 * can look up than a rounded sentence that is false.
 *
 * Local to this file on purpose — the card is the only surface that renders a
 * cap today. A second one would move this beside `describeCadence`.
 */
const rateCapLine = (cap: { maxRuns: number; windowMs: number } | null): string => {
  if (cap === null) return 'none';
  const runs = `at most ${String(cap.maxRuns)} ${cap.maxRuns === 1 ? 'run' : 'runs'}`;
  const window = windowInWords(cap.windowMs);
  return window === null ? `${runs} per ${String(cap.windowMs)} ms` : `${runs} ${window}`;
};

/**
 * The card for editing one existing routine in place.
 *
 * WHAT CHANGES is the card's whole job: an "edit routine" approved blind is
 * consent to anything, so every changing field is shown as `old → new`, with
 * the old half read from the routine's own stored row (`current`) — trusted
 * state, not model input. The cadence always travels with the zone it will be
 * read in, for the create card's reason. The prompt stays off the card (the
 * head-of-file rule); when it changes, the card says THAT it changes, in the
 * card's own words, so the model cannot author a sentence onto the surface.
 * `current` is null when the id is unknown, foreign, or racing a delete — the
 * execute path refuses those, so the card degrades to new-values-only.
 */
export function summarizeScheduleUpdate(
  input: unknown,
  current: ScheduleDef | null,
  defaultTimeZone: string,
  now: string
): ToolSummary {
  const source = asRecord(input) as UpdateSummaryInput;
  const id = echoToolArgument(source.scheduleId, MAX_ECHOED_ID_CHARS);
  const currentTitle =
    current === null ? null : echoToolArgument(current.title, MAX_ECHOED_TITLE_CHARS);
  const title = echoToolArgument(source.title, MAX_ECHOED_TITLE_CHARS);
  const cron = echoToolArgument(source.cron, MAX_ECHOED_CRON_CHARS);
  const timeZone = echoToolArgument(source.timeZone, MAX_ECHOED_ZONE_CHARS);
  // The zone the (possibly unchanged) cadence will be read in after the edit.
  const effectiveZone = timeZone ?? (current === null ? null : current.timeZone);
  // MOVING BETWEEN SHAPES IS A CADENCE CHANGE. An edit that names only `runAt`
  // used to move nothing on this card — it said "Only what is shown here
  // changes" and then showed nothing — and a one-off's own current shape
  // printed as "null (zone)", because the old half read `cron` and a one-off
  // has none.
  const moment = describeMoment(source.runAt, effectiveZone ?? defaultTimeZone, now);
  const currentShape =
    current === null
      ? null
      : ((current.cron === null
          ? null
          : withZone(describeCadence(current.cron), current.timeZone, defaultTimeZone)) ??
        (current.runAt === null
          ? null
          : withZone(
              `once at ${describeMoment(current.runAt, current.timeZone, now) ?? current.runAt}`,
              current.timeZone,
              defaultTimeZone
            )));
  // Each half of the change line carries the clock it is read on, because the
  // ZONE is one of the things an edit can move.
  const nextCron = cron ?? current?.cron ?? null;
  const nextShape = withZone(
    moment !== null
      ? `once at ${moment}`
      : nextCron === null
        ? 'unchanged'
        : describeCadence(nextCron),
    effectiveZone ?? defaultTimeZone,
    defaultTimeZone
  );
  const cadenceMoves = cron !== null || timeZone !== null || moment !== null;
  const rateCap = asRecord(source.rateCap) as { maxRuns?: unknown; windowMs?: unknown };
  const rateCapGiven =
    source.rateCap === null ||
    (typeof rateCap.maxRuns === 'number' && typeof rateCap.windowMs === 'number');
  return {
    question:
      currentTitle === null
        ? 'Let this agent change one of its own routines? Only what is shown here changes — it stays the same routine, and its past work is kept.'
        : `Let this agent change its routine “${currentTitle}”? Only what is shown here changes — it stays the same routine, and its past work is kept.`,
    // The routine's ID is deliberately absent: it was rendered as a row labelled
    // "Routine" carrying a hash, which is the opposite of naming the thing
    // (DS-05). The question above names it; the target below addresses it.
    redactedArgs: {
      ...(title === null ? {} : { routine: changeLine(currentTitle, title) }),
      ...(cadenceMoves ? { cadence: changeLine(currentShape, nextShape) } : {}),
      // Model-written prose never reaches a consent surface; the card still
      // must say the instructions move, in its own words.
      ...(source.prompt === undefined ? {} : { instructions: 'rewritten (not shown on cards)' }),
      ...(rateCapGiven
        ? {
            rateCap: changeLine(
              current === null ? null : rateCapLine(current.rateCap),
              rateCapLine(
                source.rateCap === null
                  ? null
                  : { maxRuns: rateCap.maxRuns as number, windowMs: rateCap.windowMs as number }
              )
            ),
          }
        : {}),
    },
    riskProfile: 'medium',
    target: id === null ? undefined : scheduleTarget(id),
  };
}

/**
 * The card for pausing or resuming one routine.
 *
 * It NAMES the routine, from its own stored row, for the delete card's reason:
 * an agent may keep several, and "one of its own routines" beside a hash the
 * card called "Routine" left the reader answering about none of them in
 * particular. `current` is null when the id is unknown, foreign, or racing a
 * delete — the execute path refuses those, so the card degrades to the generic
 * sentence rather than to the id.
 */
export function summarizeScheduleSetEnabled(
  input: unknown,
  current: ScheduleDef | null
): ToolSummary {
  const source = asRecord(input) as AddressedSummaryInput;
  const id = echoToolArgument(source.scheduleId, MAX_ECHOED_ID_CHARS);
  const title = current === null ? null : echoToolArgument(current.title, MAX_ECHOED_TITLE_CHARS);
  // A non-boolean flag falls back to the pause wording: the store will refuse
  // the call anyway, and "pause" is the direction that removes work rather than
  // adding it, so the card can never understate what an allow would do.
  const act = source.enabled === true ? 'resume' : 'pause';
  return {
    question:
      title === null
        ? `Let this agent ${act} one of its own routines?`
        : `Let this agent ${act} its routine “${title}”?`,
    redactedArgs: {},
    riskProfile: 'medium',
    target: id === null ? undefined : scheduleTarget(id),
  };
}

/**
 * The card for permanently removing one routine.
 *
 * It NAMES the routine, from its own stored row — trusted state, never model
 * input, exactly as the update card reads its old halves. "One of its own
 * routines" left the reader approving a deletion they could not identify: an
 * agent may keep several, and the id in the arguments is not a name.
 * `current` is null when the id is unknown, foreign, or racing a delete; the
 * execute path refuses those, so the card degrades to the generic sentence.
 */
export function summarizeScheduleDelete(input: unknown, current: ScheduleDef | null): ToolSummary {
  const source = asRecord(input) as AddressedSummaryInput;
  const id = echoToolArgument(source.scheduleId, MAX_ECHOED_ID_CHARS);
  const title = current === null ? null : echoToolArgument(current.title, MAX_ECHOED_TITLE_CHARS);
  return {
    question:
      title === null
        ? 'Let this agent delete one of its own routines? The routine stops for good; past results are kept.'
        : `Let this agent delete its routine “${title}”? The routine stops for good; past results are kept.`,
    // The question is the whole card. A row repeating the title would be noise,
    // and the row that used to carry the id was a hash nobody can act on.
    redactedArgs: {},
    riskProfile: 'medium',
    target: id === null ? undefined : scheduleTarget(id),
  };
}
