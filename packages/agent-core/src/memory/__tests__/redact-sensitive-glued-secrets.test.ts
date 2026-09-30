import { describe, expect, it } from 'vitest';

import {
  containsSensitiveData,
  redactSensitive,
  redactSensitiveDetailed,
} from '../redact-sensitive.js';

/*
 * SECRET-MASK-4, from Claude pre-check PC10 on #519. The patterns used to run
 * in order, each over what the last one left, so one secret's mask could hide
 * the label of the next: the bearer token's alphabet takes
 * `cafe.orders.Q7mZ4kWp9.password=`, `=` padding and all, and the credential
 * pair then found no `password=` in front of its value. Now every pattern reads
 * the same unmasked text and the mask is the union of what they find.
 *
 * Every value here is an obviously fake, credential-SHAPED string. Test names
 * carry the family and the character class, never the value.
 */

const SENTINEL = '[redacted]';
const READER_VIEW = /[\p{Cf}\p{DI}\p{M}]/gu;
const FRAGMENT_LENGTH = 4;

/** The first FRAGMENT_LENGTH piece of `value` a reader can still see in `text`, or null. */
function leftoverFragment(text: string, value: string): string | null {
  const visible = text.replace(READER_VIEW, '');
  for (let start = 0; start + FRAGMENT_LENGTH <= value.length; start += 1) {
    const piece = value.slice(start, start + FRAGMENT_LENGTH);
    if (visible.includes(piece)) return piece;
  }
  return null;
}

describe('a password glued to a bearer token is still masked (SECRET-MASK-4)', () => {
  const PASSWORD = 'Winter-bookings-2026';
  const TOKEN = 'cafe.orders.Q7mZ4kWp9';

  // PC10's inputs (evidence/PC-519/pc10-extra-2-report.txt), and the card's
  // keycap form. Each one used to come out as `[redacted]` plus the password.
  const cases = [
    ['as typed', `Bearer ${TOKEN}.password=${PASSWORD}`, SENTINEL],
    [
      'with a zero-width space inside Bearer',
      `Bear\u200Ber ${TOKEN}.password=${PASSWORD}`,
      SENTINEL,
    ],
    [
      'with a keycap mark inside the password',
      `Bearer ${TOKEN}.password=Winter-bookings\u20E3-2026`,
      SENTINEL,
    ],
    [
      'with a zero-width space inside Bearer and inside the password',
      `Bear\u200Ber ${TOKEN}.password=Winter-book\u200Bings-2026`,
      SENTINEL,
    ],
    [
      'with a zero-width space inside Bearer and an accent inside the password',
      `Bear\u200Ber ${TOKEN}.password=Winter-bookings\u0301-2026`,
      SENTINEL,
    ],
    [
      "as PC10's fuzz found it, after an earlier mask",
      `${SENTINEL} Bear\u202A\u17B4er ${TOKEN}.password=Winter-bookings\u20E3-2026`,
      `${SENTINEL} ${SENTINEL}`,
    ],
    [
      'inside a cleaning note',
      `Cleaning note: Bearer ${TOKEN}.password=${PASSWORD} for the Friday clean`,
      `Cleaning note: ${SENTINEL} for the Friday clean`,
    ],
  ] as const;

  it.each(cases)('is flagged by detection %s, as it already was', (_name, text) => {
    expect(containsSensitiveData(text).matched).toEqual(['bearer', 'credential_pair']);
  });

  it.each(cases)('masks all of it %s, and reports both patterns', (_name, text, masked) => {
    const outcome = redactSensitiveDetailed(text);

    expect(outcome).toEqual({
      value: masked,
      redacted: true,
      patterns: ['bearer', 'credential_pair'],
    });
    expect(leftoverFragment(outcome.value, PASSWORD)).toBeNull();
    expect(leftoverFragment(outcome.value, TOKEN)).toBeNull();
    expect(redactSensitiveDetailed(outcome.value).redacted).toBe(false);
  });
});

/*
 * A union can end a mask where a value pattern, reading the masked text, runs
 * on: the pair's value stops at the key block's first space, the block's mask
 * at its footer, and `password=[redacted].` would read as a new value. A round
 * that merged two masks is therefore read once more. One that merged nothing
 * is final, as a pass always was.
 */
describe('a mask merged from two matches is read once more (SECRET-MASK-4)', () => {
  const PEM = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIBVgIBADANBgkqhkiG9w0B',
    '-----END PRIVATE KEY-----',
  ].join('\n');

  it('masks a pair value that runs into a key block, and masking it again changes nothing', () => {
    const outcome = redactSensitiveDetailed(
      `password=Fjord-Quill-4417.${PEM}. Leads list attached`
    );

    expect(outcome).toEqual({
      value: `password=${SENTINEL} Leads list attached`,
      redacted: true,
      patterns: ['pem_private_key', 'credential_pair'],
    });
    expect(redactSensitive(outcome.value)).toBe(outcome.value);
  });

  it('leaves a quoted value with nothing merged exactly as it was', () => {
    expect(redactSensitive('token: "Harbour lane 2026"booking note')).toBe(
      `token: ${SENTINEL}booking note`
    );
  });
});

/*
 * The whole class, not just PC10's pair: two secrets from different families,
 * glued by a separator or by a character the view drops, inside ordinary
 * business text. Seeded, so a failure names a case that can be replayed.
 */
describe('two glued secrets from different families are both masked (SECRET-MASK-4)', () => {
  const SEED = 0x5ec4_0a54;
  const CASES = 2400;
  /** Fused joins left unmasked at this seed on 9c93f50b and on this change alike. */
  const FUSED_LIMIT = 117;

  interface Secret {
    readonly family: string;
    readonly text: string;
    /** What must not survive: the secret itself, never a label kept by design. */
    readonly values: readonly string[];
  }

  const SECRETS: readonly Secret[] = [
    { family: 'bearer', text: 'Bearer Yq3.Tm8Kx.Lp5Wz2Rv', values: ['Yq3.Tm8Kx.Lp5Wz2Rv'] },
    { family: 'pair', text: 'password=Fjord-Quill-4417', values: ['Fjord-Quill-4417'] },
    { family: 'pair', text: 'api_key: Zebu9Vox3Hent', values: ['Zebu9Vox3Hent'] },
    { family: 'pair', text: 'token=Mox8-Pyre5-Jolt', values: ['Mox8-Pyre5-Jolt'] },
    {
      family: 'provider',
      text: 'sk-test-B7vQ2nXk9Lr4Wd8Hs1',
      values: ['sk-test-B7vQ2nXk9Lr4Wd8Hs1'],
    },
    {
      family: 'github',
      text: 'ghp_N4cR8tY2wQ6zK1mV5bJ9sL3dF7',
      values: ['ghp_N4cR8tY2wQ6zK1mV5bJ9sL3dF7'],
    },
    { family: 'slack', text: 'xoxb-2231-Gv7Rk3Qp9Zt4', values: ['xoxb-2231-Gv7Rk3Qp9Zt4'] },
    { family: 'aws', text: 'AKIAJ7QX3M5N9P2R4T6V', values: ['AKIAJ7QX3M5N9P2R4T6V'] },
    {
      family: 'jwt',
      text: 'eyJhbGciOiJIUzI1NiJ9.eyJyb29tIjoiNDIifQ.c2lnbmVkLWJ5LWthdGU',
      values: ['eyJhbGciOiJIUzI1NiJ9.eyJyb29tIjoiNDIifQ.c2lnbmVkLWJ5LWthdGU'],
    },
    {
      family: 'pem',
      text: '-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0B\nAQEFAASCAUAwggE8AgEAAkEA\n-----END PRIVATE KEY-----',
      values: ['MIIBVgIBADANBgkqhkiG9w0B', 'AQEFAASCAUAwggE8AgEAAkEA'],
    },
  ];

  const GLUES: readonly (readonly [name: string, glue: string])[] = [
    ['nothing', ''],
    ['a full stop', '.'],
    ['a slash', '/'],
    ['a hyphen', '-'],
    ['an underscore', '_'],
    ['a colon', ':'],
    ['a space', ' '],
    ['a zero-width space', '\u200B'],
    ['a zero-width non-joiner', '\u200C'],
    ['a zero-width joiner', '\u200D'],
    ['a word joiner', '\u2060'],
    ['a soft hyphen', '\u00AD'],
    ['a byte order mark', '\uFEFF'],
    ['a left-to-right embedding', '\u202A'],
    ['a right-to-left override', '\u202E'],
    ['a first strong isolate', '\u2068'],
    ['a tag character', '\u{E0041}'],
    ['a variation selector', '\uFE0F'],
    ['a combining grapheme joiner', '\u034F'],
    ['a combining acute accent', '\u0301'],
    ['a combining keycap', '\u20E3'],
    ['a Hangul filler', '\u3164'],
    ['a Khmer inherent vowel', '\u17B4'],
  ];

  const PREFIXES = [
    '',
    'Booking note for the Friday deep clean: ',
    'Order line 3, window cleaning for two flats, ',
    'Hi Sam, as discussed on the call ',
  ];
  const SUFFIXES = [
    '',
    ' thanks, see you at nine.',
    ', invoice due on the fourteenth.',
    '. Leads list attached for Monday.',
  ];

  /** mulberry32: small, fast and the same on every engine. */
  function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  interface Case {
    readonly index: number;
    readonly first: Secret;
    readonly second: Secret;
    readonly glueName: string;
    readonly text: string;
    /**
     * The join puts a word character against the first secret's last one or
     * the second secret's first one (no glue between two word characters, or
     * `_`), so a pattern's `\b` cannot hold there in any reading. See the
     * fused-join test below.
     */
    readonly fused: boolean;
  }

  const WORD_END = /\w$/u;
  const WORD_START = /^\w/u;

  function generate(): Case[] {
    const next = random(SEED);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const cases: Case[] = [];
    for (let index = 0; index < CASES; index += 1) {
      const first = pick(SECRETS);
      const second = pick(SECRETS.filter(({ family }) => family !== first.family));
      const [glueName, glue] = pick(GLUES);
      const text = `${pick(PREFIXES)}${first.text}${glue}${second.text}${pick(SUFFIXES)}`;
      const fused =
        (WORD_END.test(first.text) && WORD_START.test(`${glue}${second.text}`)) ||
        (WORD_END.test(`${first.text}${glue}`) && WORD_START.test(second.text));
      cases.push({ index, first, second, glueName, text, fused });
    }
    return cases;
  }

  /** What is wrong with the mask of one case, or null. */
  function fault(entry: Case): string | null {
    const outcome = redactSensitiveDetailed(entry.text);
    const where = `#${entry.index} ${entry.first.family} + ${entry.glueName} + ${entry.second.family}`;
    if (!containsSensitiveData(entry.text).hit) return `${where}: not detected`;
    for (const secret of [entry.first, entry.second]) {
      for (const value of secret.values) {
        if (leftoverFragment(outcome.value, value) !== null) {
          return `${where}: part of the ${secret.family} value survives`;
        }
      }
    }
    if (redactSensitive(outcome.value) !== outcome.value) return `${where}: not idempotent`;
    return null;
  }

  const cases = generate();
  const faultsOf = (fused: boolean): string[] =>
    cases
      .filter((entry) => entry.fused === fused)
      .map(fault)
      .filter((found): found is string => found !== null);

  it('uses no value fragment that the kept text could contain by chance', () => {
    const kept = [...PREFIXES, ...SUFFIXES, 'password=', 'api_key: ', 'token=', SENTINEL].join(
      '\n'
    );
    for (const secret of SECRETS) {
      for (const value of secret.values) expect(leftoverFragment(kept, value)).toBeNull();
    }
  });

  it(`masks every value wherever the join leaves a word break (seed 0x${SEED.toString(16)})`, () => {
    expect(cases.filter(({ fused }) => !fused).length).toBeGreaterThanOrEqual(2000);
    const faults = faultsOf(false);

    expect({ count: faults.length, first: faults.slice(0, 12) }).toEqual({ count: 0, first: [] });
  });

  /*
   * A fused join is the accepted limit this card leaves alone: `…Rvpassword=`
   * or `AKIA…T6V_ghp_…` reads as one word, and every shaped pattern starts and
   * most end on `\b`, exactly as `Refsk-…` is not a key. The union cannot
   * help where no pattern matches, and loosening `\b` would start matches
   * inside ordinary words. Base leaves the same values; the count may only
   * fall.
   */
  it('leaves no more fused joins unmasked than the accepted limit', () => {
    expect(faultsOf(true).length).toBeLessThanOrEqual(FUSED_LIMIT);
  });
});
