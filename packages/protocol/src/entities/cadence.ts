/**
 * HOW A ROUTINE'S CADENCE IS SAID OUT LOUD (DS-05, WS-15).
 *
 * A cron expression is the WIRE's way of writing "how often", and it was
 * reaching the screen unchanged — a two-minute step on a routine's chip, a
 * whole expression under the word "Cron" on the consent card a person has to
 * answer. Three separate lanes filed the same defect, which is what happens
 * when two surfaces each own a copy of one vocabulary and neither is complete.
 *
 * So the sentence is written ONCE, here, beside the schema that decides what a
 * valid cron even is — the same reason {@link attachmentSizeLabel} and
 * {@link taskOriginLabel} live in this package: a chip and a card describing
 * the same fact differently is a bug, and the only floor both the renderer and
 * `@worksmith/agent-core` stand on is the protocol.
 *
 * ─── TRUTH BEFORE COVERAGE ───────────────────────────────────────────────────
 *
 * {@link describeCadence} hands back the expression VERBATIM for anything it
 * cannot say truthfully, and that policy is the point rather than a gap: a
 * wrong cadence line is worse than a literal one, because a reader can look up
 * a literal and cannot know a sentence is lying to them.
 *
 * The sharp edge is the step form. A minute step of SEVEN fires at :00, :07 …
 * :56 and then wraps to :00 — a four-minute gap — so "Every 7 minutes" would be
 * false. A step only reads as an interval when it divides its own field evenly
 * (60 for minutes, 24 for hours); everything else keeps the expression.
 */

/** Sunday-first, the way cron numbers the week. */
const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

/** Monday-first, the way a week is read: `0,6` is "Saturday and Sunday". */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const MONDAY_TO_FRIDAY = [1, 2, 3, 4, 5] as const;

const ORDINAL_SUFFIXES = ['th', 'st', 'nd', 'rd'] as const;

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * The app's one 12-hour clock, from a wall-clock hour and minute.
 *
 * The same grammar the renderer's `clockTimeLabel` writes, and pinned against
 * it by `cadence-vocabulary.test.ts`: a routine whose chip said "Daily at
 * 19:00" over a next-run line reading "7:00 PM" showed one instant twice, in
 * two notations (D-94).
 */
const clockFace = (hour: number, minute: number): string =>
  `${String(hour % 12 || 12)}:${pad(minute)} ${hour < 12 ? 'AM' : 'PM'}`;

const ordinal = (value: number): string => {
  const teens = value % 100;
  if (teens >= 11 && teens <= 13) return `${String(value)}th`;
  return `${String(value)}${ORDINAL_SUFFIXES[value % 10] ?? 'th'}`;
};

/** `a`, `a and b`, `a, b and c` — a serial list, no Oxford comma. */
const listPhrase = (items: readonly string[]): string => {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
};

/** A plain integer field inside its bounds, or `null` for anything else. */
const numberIn = (field: string, minimum: number, maximum: number): number | null => {
  if (!/^\d{1,2}$/.test(field)) return null;
  const value = Number(field);
  return value >= minimum && value <= maximum ? value : null;
};

/**
 * The interval a step field states, when it states one honestly: `span` is the
 * width of the field it sits in, and a step that does not divide it evenly is
 * not an interval at all (see the head-of-file note).
 */
const stepIn = (field: string, span: number): number | null => {
  if (field === '*') return 1;
  const match = /^\*\/(\d{1,2})$/.exec(field);
  if (match?.[1] === undefined) return null;
  const step = Number(match[1]);
  return step >= 1 && span % step === 0 ? step : null;
};

/** The days a cron day-of-week field names, or `null` when it is not a set. */
function weekdaySet(field: string): ReadonlySet<number> | null {
  if (field === '*') return new Set(DAY_NAMES.map((_, day) => day));
  const days = new Set<number>();
  for (const segment of field.split(',')) {
    // Cron accepts both 0 and 7 for Sunday.
    const single = numberIn(segment, 0, 7);
    if (single !== null) {
      days.add(single % 7);
      continue;
    }
    const range = /^(\d)-(\d)$/.exec(segment);
    if (range?.[1] === undefined || range[2] === undefined) return null;
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > 7 || end > 7 || start > end) return null;
    for (let day = start; day <= end; day += 1) days.add(day % 7);
  }
  return days.size === 0 ? null : days;
}

/** "day" · "weekday" · "Monday, Wednesday and Friday" — what follows "Every". */
function weekdayPhrase(days: ReadonlySet<number>): string {
  if (days.size === DAY_NAMES.length) return 'day';
  // The one named set worth its own word: it is the commonest cadence in the
  // app and spelling it out would be the longest sentence in it.
  if (days.size === MONDAY_TO_FRIDAY.length && MONDAY_TO_FRIDAY.every((day) => days.has(day))) {
    return 'weekday';
  }
  return listPhrase(WEEK_ORDER.filter((day) => days.has(day)).map((day) => DAY_NAMES[day]));
}

/**
 * A cron expression as a sentence — "Every 5 minutes", "Every weekday at 9:00
 * AM", "Every month on the 1st at 8:00 AM" — or the expression itself when no
 * sentence would be true of it.
 *
 * Never renders a zone: the cadence is the same words wherever it is read, and
 * WHOSE clock it is on is a fact about the row that the caller marks once
 * (D-94b) rather than one repeated inside every string.
 */
export function describeCadence(cron: string): string {
  const trimmed = cron.trim();
  return readCadence(trimmed) ?? cron;
}

function readCadence(cron: string): string | null {
  const fields = cron.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = fields;
  if (
    minuteField === undefined ||
    hourField === undefined ||
    dayOfMonthField === undefined ||
    dayOfWeekField === undefined
  ) {
    return null;
  }
  // A month restriction is a YEARLY cadence, which this vocabulary has no shape
  // for; "Every month on the 1st" would be flatly wrong for it.
  if (monthField !== '*') return null;
  const everyDay = dayOfMonthField === '*' && dayOfWeekField === '*';

  // Minute intervals, and the hourly cadence that is the same field at rest.
  if (everyDay && hourField === '*') {
    const step = stepIn(minuteField, 60);
    if (step !== null) return step === 1 ? 'Every minute' : `Every ${String(step)} minutes`;
    const minute = numberIn(minuteField, 0, 59);
    if (minute === null) return null;
    return minute === 0 ? 'Every hour' : `Every hour at :${pad(minute)}`;
  }

  // Hour intervals, at a fixed minute past.
  if (everyDay && hourField.startsWith('*/')) {
    const step = stepIn(hourField, 24);
    const minute = numberIn(minuteField, 0, 59);
    if (step === null || minute === null) return null;
    const past = minute === 0 ? '' : ` at :${pad(minute)}`;
    return step === 1 ? `Every hour${past}` : `Every ${String(step)} hours${past}`;
  }

  // A fixed time of day, on whichever days the two day fields name.
  const minute = numberIn(minuteField, 0, 59);
  const hour = numberIn(hourField, 0, 23);
  if (minute === null || hour === null) return null;
  const at = `at ${clockFace(hour, minute)}`;

  if (dayOfMonthField !== '*') {
    // Vixie cron fires when EITHER day field matches once both are restricted,
    // and no short sentence says that without misleading somebody.
    if (dayOfWeekField !== '*') return null;
    // Only days 1-28 exist in every month. "Every month on the 31st" is false:
    // it fires in seven months of twelve. Same shape as the step rule above —
    // a day-of-month is "every month" only when every month has one.
    const day = numberIn(dayOfMonthField, 1, 28);
    return day === null ? null : `Every month on the ${ordinal(day)} ${at}`;
  }

  const days = weekdaySet(dayOfWeekField);
  return days === null ? null : `Every ${weekdayPhrase(days)} ${at}`;
}

/**
 * WHOSE CLOCK A TIME IS ON, in words — "New York time" — or `null` when it is
 * the reader's own and there is nothing to say.
 *
 * An IANA id is a machine address (`America/New_York`), and printing one as a
 * row on a consent card asks the reader to translate. The place name is the
 * half of it a person recognises; `UTC` and the `GMT±N` names already read as
 * clocks, so they are left as they are rather than made into "UTC time".
 */
export function timeZoneInWords(timeZone: string, readerTimeZone: string): string | null {
  if (timeZone === readerTimeZone) return null;
  const place = (timeZone.split('/').at(-1) ?? timeZone).split('_').join(' ');
  if (place.length === 0) return timeZone;
  return /^(?:UTC|GMT)/.test(place) ? place : `${place} time`;
}
