import { describe, expect, it } from 'vitest';

import {
  containsSensitiveData,
  redactSensitive,
  redactSensitiveDetailed,
} from '../redact-sensitive.js';

/*
 * SECRET-MASK-2: a key pasted with an invisible or joining character inside it
 * looks whole on screen, but the pattern set's character classes are ASCII, so
 * the hidden character split it into two halves too short to match. The mask
 * left it in the text and the credential gate never warned (LP2 and PC3).
 *
 * Every value here is an obviously fake, credential-SHAPED string. Test names
 * carry the character class and the pattern family, never the value.
 */

const SENTINEL = '[redacted]';

/** Each class of character that can sit inside a key without being seen. */
const HIDDEN: readonly (readonly [name: string, mark: string])[] = [
  ['zero-width space', '\u200B'],
  ['zero-width non-joiner', '\u200C'],
  ['zero-width joiner', '\u200D'],
  ['word joiner', '\u2060'],
  ['soft hyphen', '\u00AD'],
  ['byte order mark', '\uFEFF'],
  ['right-to-left override', '\u202E'],
  ['first strong isolate', '\u2068'],
  ['tag character', '\u{E0041}'],
  ['variation selector 16', '\uFE0F'],
  ['combining acute accent', '\u0301'],
  ['combining grapheme joiner', '\u034F'],
  ['Hangul filler', '\u3164'],
  ['zero-width space then an accent', '\u200B\u0301'],
];

const PROVIDER_KEY = ['sk', 'test', 'SM2FAKEVALUE0000111122223333'].join('-');
const BEARER_TOKEN = 'cafe.orders.b7Q2x9Lm4Pz';
const PAIR_VALUE = 'Winter-bookings-2026';
const PROSE_VALUE = 'Harbour-lane-2026';
const BLOB = 'Zm9vYmFyMDEyMzQ1Njc4OWFiY2RlZmdoaWprbG1ub3BxcnN0';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJib29raW5ncyJ9.c2lnbmF0dXJlMDEyMzQ1';
const PEM_BODY = ['QUJDREVGR0hJSktM', 'TU5PUFFSU1RVVldY'];

function split(value: string, at: number, mark: string): string {
  return `${value.slice(0, at)}${mark}${value.slice(at)}`;
}

interface Family {
  readonly name: string;
  /** The pattern the split value must still be reported as. */
  readonly pattern: string;
  /** The secret itself, for the leftover-fragment check. */
  readonly secret: string;
  readonly text: (mark: string) => string;
  /** The exact masked text: context kept, the whole secret gone. */
  readonly masked: (mark: string) => string;
}

const FAMILIES: readonly Family[] = [
  {
    name: 'provider key, split early',
    pattern: 'provider_key',
    secret: PROVIDER_KEY,
    text: (mark) => `Portal key ${split(PROVIDER_KEY, 12, mark)} for the bookings`,
    masked: () => `Portal key ${SENTINEL} for the bookings`,
  },
  {
    name: 'provider key, split late',
    pattern: 'provider_key',
    secret: PROVIDER_KEY,
    text: (mark) => `Portal key ${split(PROVIDER_KEY, 30, mark)} for the bookings`,
    masked: () => `Portal key ${SENTINEL} for the bookings`,
  },
  {
    name: 'bearer header',
    pattern: 'bearer',
    secret: BEARER_TOKEN,
    text: (mark) => `Authorization: Bearer ${split(BEARER_TOKEN, 4, mark)}`,
    masked: () => `Authorization: ${SENTINEL}`,
  },
  {
    name: 'password= with the label split',
    pattern: 'credential_pair',
    secret: PAIR_VALUE,
    text: (mark) => `${split('password', 4, mark)}=${PAIR_VALUE}`,
    masked: (mark) => `${split('password', 4, mark)}=${SENTINEL}`,
  },
  {
    name: 'password= with the value split',
    pattern: 'credential_pair',
    secret: PAIR_VALUE,
    text: (mark) => `password=${split(PAIR_VALUE, 6, mark)}`,
    masked: () => `password=${SENTINEL}`,
  },
  {
    name: 'prose password with the label split',
    pattern: 'credential_prose',
    secret: PROSE_VALUE,
    text: (mark) => `my ${split('password', 4, mark)} is ${PROSE_VALUE}`,
    masked: (mark) => `my ${split('password', 4, mark)} is ${SENTINEL}`,
  },
  {
    name: 'prose password with the value split',
    pattern: 'credential_prose',
    secret: PROSE_VALUE,
    text: (mark) => `my password is ${split(PROSE_VALUE, 7, mark)}`,
    masked: () => `my password is ${SENTINEL}`,
  },
  {
    name: 'high-entropy blob',
    pattern: 'high_entropy_blob',
    secret: BLOB,
    text: (mark) => `Backup code ${split(BLOB, 12, mark)} for the till`,
    masked: () => `Backup code ${SENTINEL} for the till`,
  },
  {
    name: 'JWT',
    pattern: 'jwt',
    secret: JWT,
    text: (mark) => `Session ${split(JWT, 8, mark)} for the bookings page`,
    masked: () => `Session ${SENTINEL} for the bookings page`,
  },
  {
    name: 'PEM block with the header split',
    pattern: 'pem_private_key',
    secret: PEM_BODY.join(''),
    text: (mark) =>
      [
        'Server setup:',
        `-----BEGIN ${split('PRIVATE', 4, mark)} KEY-----`,
        ...PEM_BODY,
        '-----END PRIVATE KEY-----',
        'thanks',
      ].join('\n'),
    masked: () => `Server setup:\n${SENTINEL}\nthanks`,
  },
];

const INVISIBLE = /[\p{Cf}\p{DI}\p{M}]/gu;
const FRAGMENT_LENGTH = 6;

/** The first piece of `secret` (FRAGMENT_LENGTH long) still readable in `text`, or null. */
function leftoverFragment(text: string, secret: string): string | null {
  const visible = text.replace(INVISIBLE, '');
  for (let start = 0; start + FRAGMENT_LENGTH <= secret.length; start += 1) {
    const piece = secret.slice(start, start + FRAGMENT_LENGTH);
    if (visible.includes(piece)) return `fragment at ${start}`;
  }
  return null;
}

describe('a secret split by an invisible character is still caught (SECRET-MASK-2)', () => {
  const cases = FAMILIES.flatMap((family) =>
    HIDDEN.map(([character, mark]) => ({ family, character, mark }))
  );

  it.each(cases)('$family.name, split by a $character', ({ family, mark }) => {
    const text = family.text(mark);

    expect(containsSensitiveData(text).matched).toContain(family.pattern);

    const outcome = redactSensitiveDetailed(text);
    expect(outcome.patterns).toContain(family.pattern);
    expect(outcome.value).toBe(family.masked(mark));
    expect(leftoverFragment(outcome.value, family.secret)).toBeNull();
    // A second pass has nothing left to do.
    expect(redactSensitiveDetailed(outcome.value).redacted).toBe(false);
  });

  it('reports pattern names only, never the value', () => {
    const text = `Portal key ${split(PROVIDER_KEY, 12, '\u200B')} for the bookings`;
    const detection = containsSensitiveData(text);
    const outcome = redactSensitiveDetailed(text);

    expect(JSON.stringify(detection)).not.toContain('SM2FAKE');
    expect(JSON.stringify(outcome.patterns)).not.toContain('SM2FAKE');
  });

  it('keeps the hidden characters that sit outside the secret', () => {
    const text = `Portal\u200B key ${split(PROVIDER_KEY, 12, '\u2060')} for\u00A0the bookings\uFE0F`;

    expect(redactSensitive(text)).toBe(`Portal\u200B key ${SENTINEL} for\u00A0the bookings\uFE0F`);
  });

  it('still masks a key the plain text caught, even where the view would join it to a word', () => {
    // A zero-width space is also a word break: the plain text has a boundary
    // before the key that the view does not, so both are consulted.
    const text = `Reference abc\u200B${PROVIDER_KEY} for the bookings`;

    expect(containsSensitiveData(text).matched).toContain('provider_key');
    expect(redactSensitive(text)).toBe(`Reference abc\u200B${SENTINEL} for the bookings`);
  });
});

describe('a no-break space in place of a separator is still a separator', () => {
  it.each([
    ['bearer', `Authorization: Bearer\u00A0${BEARER_TOKEN}`, `Authorization: ${SENTINEL}`],
    ['credential_pair', `password=\u00A0${PAIR_VALUE}`, `password=\u00A0${SENTINEL}`],
    ['credential_prose', `my password is\u202F${PROSE_VALUE}`, `my password is\u202F${SENTINEL}`],
    ['credential_prose', `my password\u00A0is ${PROSE_VALUE}`, `my password\u00A0is ${SENTINEL}`],
  ])('%s', (pattern, text, masked) => {
    expect(containsSensitiveData(text).matched).toContain(pattern);
    expect(redactSensitive(text)).toBe(masked);
  });
});

describe('ordinary text with hidden characters comes out byte-identical', () => {
  it.each([
    [
      'an emoji ZWJ sequence',
      'Our chefs \u{1F469}\u200D\u{1F373}\u{1F468}\u200D\u{1F373} planned the winter menu',
    ],
    ['a keycap and a heart with VS16', 'Table 1\uFE0F\u20E3 is booked \u2764\uFE0F for Friday'],
    ['NFD accented names', 'Booking for Jose\u0301 and Rene\u0301e at the Cafe\u0301 on Friday'],
    ['no-break spaces', 'Table for 4\u00A0people at 7\u00A0pm, deposit 120\u202FEUR, room\u2007B'],
    [
      'soft hyphens in long words',
      'Reser\u00ADva\u00ADtion con\u00ADfir\u00ADma\u00ADtion for the win\u00ADter menu',
    ],
    [
      'Persian with a ZWNJ',
      '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u06CC\u06A9 \u0645\u06CC\u0632',
    ],
    [
      'Hindi with combining signs',
      '\u0928\u092E\u0938\u094D\u0924\u0947, \u0906\u092A\u0915\u0940 \u092C\u0941\u0915\u093F\u0902\u0917',
    ],
    ['a bidi-isolated name', 'Invoice for \u2068\u0633\u0627\u0631\u0627\u2069 is ready'],
    [
      'a benign prose continuation with a joiner',
      'the pass\u200Bword is wrong, try the one on the sticky note',
    ],
  ])('%s', (_name, text) => {
    expect(containsSensitiveData(text).hit).toBe(false);
    expect(redactSensitive(text)).toBe(text);
    expect(redactSensitiveDetailed(text).redacted).toBe(false);
  });
});

/*
 * The mask runs on the RUN ADMISSION hot path at a 64 KiB ceiling, so the view
 * must stay linear. Measured as a ratio against benign prose of the same size,
 * fastest of nine, for the reasons `redact-sensitive.test.ts` records.
 *
 * The band. Measured 2026-10-01 on an idle box (node 24): plain prose 0.9 ms;
 * the four hostile inputs 1.4 to 4.2 ms, a ratio of about 1.5x to 4.7x, because
 * text with hidden characters is swept twice (as it is, and as it reads) and
 * the view costs one walk. A per-run rescan would be quadratic here, seconds
 * rather than milliseconds. 16x sits over three times above what we measure and
 * orders of magnitude below that.
 */
describe('hidden-character view hot-path cost (SECRET-MASK-2)', () => {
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
    ['a joiner between every character', sized('Book the cafe lunch. '.split('').join('\u200B'))],
    ['split keys end to end', sized(`Key ${split(PROVIDER_KEY, 12, '\u200B')} ok. `)],
    ['one long run of accents', `e${'\u0301'.repeat(MAX_CONTENT_BYTES - 2)}f`],
    ['no-break spaces throughout', sized('Table\u00A0for\u00A0four\u202Fat\u2007seven. ')],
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
