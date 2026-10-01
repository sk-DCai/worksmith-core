import { describe, expect, it } from 'vitest';

import { buildDetectionView } from '../detection-view.js';
import { containsSensitiveData, redactSensitive } from '../redact-sensitive.js';

/*
 * SECRET-MASK-5: a control character a reader does not see (BELL, NUL, DEL…)
 * between `password` and its `=`, or between the `=` and the value, split the
 * pair for the pattern, so the credential gate admitted the text as typed. The
 * Log has masked it since SECRET-MASK-3 v1.3, because its cleanup drops those
 * characters before masking again. The detection view now hides the same set
 * the Log's cleanup drops (every Cc but a whitespace one), so the gate and the
 * mask read the pair whole while the text outside the mask keeps them.
 *
 * Every value is the benign fake `hunter2-test`. Failures name the key, the
 * separator, the position and the character's code, never a value.
 */

const SENTINEL = '[redacted]';
const VALUE = 'hunter2-test';

/** Every key name `credential_pair` knows, in each spelling it accepts. */
const KEYS = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'api_key',
  'api-key',
  'apikey',
  'access_key',
  'access-key',
  'accesskey',
  'auth',
] as const;
const SEPARATORS = ['=', ':', ' = '] as const;
/** Every C0 control (whitespace ones included) and DEL. */
const CONTROLS = [...Array.from({ length: 0x20 }, (_, code) => code), 0x7f];

const hex = (code: number): string => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

describe('a control character between a key and its value (SECRET-MASK-5)', () => {
  it.each(SEPARATORS)('is read through at every position around %j, for every key', (separator) => {
    const faults: string[] = [];
    for (const key of KEYS) {
      for (let position = 0; position <= separator.length; position += 1) {
        for (const code of CONTROLS) {
          const gap = `${separator.slice(0, position)}${String.fromCharCode(code)}${separator.slice(position)}`;
          const text = `Booking note ${key}${gap}${VALUE} for Friday`;
          const where = `${key} ${JSON.stringify(separator)} @${position} ${hex(code)}`;
          const detected = containsSensitiveData(text).matched;
          if (!detected.includes('credential_pair')) faults.push(`${where}: not detected`);
          // The label stays and the value goes. A control after the separator
          // may go with the value (the value class takes it), never stay alone.
          const masked = redactSensitive(text);
          if (masked.includes('hunter2') || !masked.endsWith(`${SENTINEL} for Friday`)) {
            faults.push(`${where}: not masked`);
          } else if (!masked.startsWith(`Booking note ${key}`)) {
            faults.push(`${where}: label lost`);
          } else if (redactSensitive(masked) !== masked) {
            faults.push(`${where}: not idempotent`);
          }
        }
      }
    }
    expect({ count: faults.length, first: faults.slice(0, 12) }).toEqual({ count: 0, first: [] });
  });

  it('keeps the control character where it stood, outside the mask', () => {
    expect(redactSensitive(`password\u0007=${VALUE} and \u0007 a bell`)).toBe(
      `password\u0007=${SENTINEL} and \u0007 a bell`
    );
  });

  it('reads a C1 control the way the Log cleanup does', () => {
    expect(redactSensitive(`password\u0085=${VALUE}`)).toBe(`password\u0085=${SENTINEL}`);
  });

  it('leaves whitespace controls in the view, where the patterns already read them', () => {
    // The BELL between two letters becomes the view's word-break marker.
    expect(buildDetectionView('Table\tfor\u0007four\nat seven').text).toBe(
      'Table\tfor\uFDD0four\nat seven'
    );
  });

  /*
   * The residual CL-1207 accepted, a control INSIDE a key name, closes with
   * this change: the view treats it like any hidden character inside a key,
   * joined across a boundary marker, exactly as a zero-width space there is.
   */
  it('also reads through one inside the key name, as it does a zero-width space', () => {
    expect(containsSensitiveData(`pass\u0007word=${VALUE}`).matched).toEqual(['credential_pair']);
    expect(redactSensitive(`pass\u0007word=${VALUE}`)).toBe(`pass\u0007word=${SENTINEL}`);
  });

  it('leaves ordinary text with control characters exactly as it was', () => {
    const text = 'Invoice\u0007 sent\u0000 to the cafe\u007F on Friday';
    expect(containsSensitiveData(text)).toEqual({ hit: false, matched: [] });
    expect(redactSensitive(text)).toBe(text);
  });
});

/*
 * The view now runs on text with control characters in it, so it must stay
 * linear on hostile input at the 64 KiB admission ceiling. Same method and band
 * as `redact-sensitive-hidden-characters.test.ts`: fastest of nine, as a ratio
 * against benign prose of the same size.
 */
describe('control-character view hot-path cost (SECRET-MASK-5)', () => {
  const MAX_CONTENT_BYTES = 64 * 1024;
  const sized = (unit: string): string =>
    unit.repeat(Math.ceil(MAX_CONTENT_BYTES / unit.length)).slice(0, MAX_CONTENT_BYTES);

  const bestCostMs = (work: () => void): number => {
    for (let index = 0; index < 3; index += 1) work();
    const samples: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      const started = performance.now();
      work();
      samples.push(performance.now() - started);
    }
    samples.sort((left, right) => left - right);
    return samples[0] ?? Number.POSITIVE_INFINITY;
  };

  const benign = sized('Please book the cafe lunch for twelve and send the invoice. ');
  const hostile: readonly (readonly [name: string, text: string])[] = [
    ['a BELL between every character', sized('Book the cafe lunch. '.split('').join('\u0007'))],
    ['split pairs end to end', sized(`password\u0007=${VALUE} `)],
    ['one long run of NULs', `a${'\u0000'.repeat(MAX_CONTENT_BYTES - 2)}b`],
    ['an unclosed quote split by DELs', `token="${'a\u007F'.repeat(MAX_CONTENT_BYTES / 2 - 4)}`],
  ];

  it.each(hostile)('detection on %s costs the same order as plain prose', (_name, text) => {
    const benignMs = bestCostMs(() => containsSensitiveData(benign));
    const hostileMs = bestCostMs(() => containsSensitiveData(text));
    expect(hostileMs).toBeLessThan(Math.max(benignMs, 0.05) * 16);
  });

  it.each(hostile)('masking on %s costs the same order as plain prose', (_name, text) => {
    const benignMs = bestCostMs(() => redactSensitive(benign));
    const hostileMs = bestCostMs(() => redactSensitive(text));
    expect(hostileMs).toBeLessThan(Math.max(benignMs, 0.05) * 16);
  });
});
