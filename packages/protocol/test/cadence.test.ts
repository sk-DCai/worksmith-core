import { describe, expect, it } from 'vitest';
import { describeCadence, timeZoneInWords } from '../src/index.js';

/**
 * ONE CADENCE SENTENCE, AND IT IS IN WORDS (DS-05, WS-15).
 *
 * The table below IS the vocabulary: one row per cron shape the app can meet,
 * asserting the exact sentence. A cadence that reads one way on a routine's
 * chip and another on a consent card is the defect three separate lanes filed,
 * so both surfaces read this one function and both are pinned here.
 */

describe('describeCadence', () => {
  const say = (cron: string): string => describeCadence(cron);

  it('reads the interval shapes an agent actually writes', () => {
    expect(say('* * * * *')).toBe('Every minute');
    expect(say('*/1 * * * *')).toBe('Every minute');
    expect(say('*/2 * * * *')).toBe('Every 2 minutes');
    expect(say('*/5 * * * *')).toBe('Every 5 minutes');
    expect(say('*/30 * * * *')).toBe('Every 30 minutes');
    expect(say('0 * * * *')).toBe('Every hour');
    expect(say('15 * * * *')).toBe('Every hour at :15');
    expect(say('0 */2 * * *')).toBe('Every 2 hours');
    expect(say('30 */2 * * *')).toBe('Every 2 hours at :30');
    expect(say('0 */12 * * *')).toBe('Every 12 hours');
  });

  it('reads a fixed time of day on the app’s own 12-hour clock', () => {
    expect(say('0 9 * * *')).toBe('Every day at 9:00 AM');
    expect(say('30 9 * * *')).toBe('Every day at 9:30 AM');
    expect(say('0 17 * * *')).toBe('Every day at 5:00 PM');
    expect(say('0 0 * * *')).toBe('Every day at 12:00 AM');
    expect(say('5 12 * * *')).toBe('Every day at 12:05 PM');
  });

  it('reads a set of weekdays as the days it actually runs on', () => {
    expect(say('0 9 * * 1-5')).toBe('Every weekday at 9:00 AM');
    expect(say('0 16 * * 5')).toBe('Every Friday at 4:00 PM');
    expect(say('0 9 * * 1,4')).toBe('Every Monday and Thursday at 9:00 AM');
    expect(say('0 9 * * 1,3,5')).toBe('Every Monday, Wednesday and Friday at 9:00 AM');
    // Cron accepts 0 and 7 for Sunday, and the list is read in week order
    // starting Monday — "Sunday and Saturday" is the same set said backwards.
    expect(say('0 10 * * 0,6')).toBe('Every Saturday and Sunday at 10:00 AM');
    expect(say('0 10 * * 7')).toBe('Every Sunday at 10:00 AM');
    expect(say('0 10 * * 0-6')).toBe('Every day at 10:00 AM');
  });

  it('reads a day of the month', () => {
    expect(say('0 8 1 * *')).toBe('Every month on the 1st at 8:00 AM');
    expect(say('0 8 2 * *')).toBe('Every month on the 2nd at 8:00 AM');
    expect(say('0 8 3 * *')).toBe('Every month on the 3rd at 8:00 AM');
    expect(say('0 8 11 * *')).toBe('Every month on the 11th at 8:00 AM');
    expect(say('0 8 22 * *')).toBe('Every month on the 22nd at 8:00 AM');
    expect(say('45 20 28 * *')).toBe('Every month on the 28th at 8:45 PM');
  });

  it('keeps the literal for a day-of-month that some months do not have', () => {
    // "Every month on the 31st" fires in seven months of twelve, so it is false
    // in the same way "Every 7 minutes" is false for */7 — the unit does not
    // divide its field evenly. 1-28 exist in every month; 29-31 do not.
    expect(say('0 0 29 * *')).toBe('0 0 29 * *');
    expect(say('0 0 30 * *')).toBe('0 0 30 * *');
    expect(say('45 20 31 * *')).toBe('45 20 31 * *');
  });

  /**
   * The fallback is a POLICY, not a gap: a wrong cadence line is worse than a
   * literal one, so anything this cannot say truthfully comes back verbatim.
   *
   * The two step forms are the sharp edge. A minute step of SEVEN fires at :00,
   * :07 … :56 and then wraps to :00 — a four-minute gap — so "Every 7 minutes"
   * would be a lie. A step is only an interval when it divides its field
   * evenly: 60 for minutes, 24 for hours.
   */
  it('hands back the expression rather than guessing', () => {
    expect(say('*/7 * * * *')).toBe('*/7 * * * *');
    expect(say('*/45 * * * *')).toBe('*/45 * * * *');
    expect(say('0 */7 * * *')).toBe('0 */7 * * *');
    expect(say('0 */5 * * *')).toBe('0 */5 * * *');
    // Vixie cron runs when EITHER day field matches once both are restricted,
    // which no short sentence says without misleading somebody.
    expect(say('0 9 1 * 1')).toBe('0 9 1 * 1');
    // A month restriction is a yearly cadence this vocabulary has no shape for.
    expect(say('0 9 1 3 *')).toBe('0 9 1 3 *');
    // Lists and ranges in the minute or hour field.
    expect(say('0,30 * * * *')).toBe('0,30 * * * *');
    expect(say('0 9-17 * * *')).toBe('0 9-17 * * *');
    // Not five fields, or not a cron at all.
    expect(say('0 8 * *')).toBe('0 8 * *');
    expect(say('0 30 9 * * *')).toBe('0 30 9 * * *');
    expect(say('')).toBe('');
    expect(say('every 5 minutes')).toBe('every 5 minutes');
    // Out of range in a field that otherwise looks readable.
    expect(say('0 24 * * *')).toBe('0 24 * * *');
    expect(say('60 9 * * *')).toBe('60 9 * * *');
    expect(say('0 9 32 * *')).toBe('0 9 32 * *');
  });

  /**
   * THE GUARD (WS-15). What this function returns is either a sentence with no
   * cron in it at all, or the expression it was handed, verbatim — never a
   * half-sentence with an expression embedded in it, which is the shape a
   * widening like this one produces when a branch is half-written.
   *
   * It scans VALUES, not files: a corpus generated here, not a walk of the
   * repo. (`routines-naming.test.ts` walks `apps/desktop/e2e/` whole, untracked
   * scratch files included, which has already cost a lane a run.)
   */
  it('never mixes words and an expression', () => {
    const fieldValues = [
      '*',
      '0',
      '9',
      '15',
      '30',
      '59',
      '1-5',
      '0,6',
      '*/2',
      '*/7',
      '1,3,5',
      '31',
    ];
    let checked = 0;
    for (const minute of fieldValues) {
      for (const hour of fieldValues) {
        for (const dayOfMonth of ['*', '1', '15', '*/2']) {
          for (const dayOfWeek of ['*', '0', '5', '1-5', '0,6', '1,3,5', '7']) {
            const cron = `${minute} ${hour} ${dayOfMonth} * ${dayOfWeek}`;
            const said = describeCadence(cron);
            checked += 1;
            if (said === cron) continue;
            expect([cron, said]).toEqual([cron, expect.not.stringMatching(/[*/]/)]);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(4000);
  });
});

describe('timeZoneInWords', () => {
  it('says nothing clever when the routine is on the reader’s own clock', () => {
    expect(timeZoneInWords('Asia/Karachi', 'Asia/Karachi')).toBeNull();
    expect(timeZoneInWords('UTC', 'UTC')).toBeNull();
  });

  it('names another zone as a place, never as an id', () => {
    expect(timeZoneInWords('America/New_York', 'Asia/Karachi')).toBe('New York time');
    expect(timeZoneInWords('Europe/Berlin', 'UTC')).toBe('Berlin time');
    expect(timeZoneInWords('America/Argentina/Buenos_Aires', 'UTC')).toBe('Buenos Aires time');
    expect(timeZoneInWords('UTC', 'Europe/Berlin')).toBe('UTC');
  });
});
