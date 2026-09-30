import { describe, expect, it } from 'vitest';

import { BOUNDARY_MARKER, markerTolerant, needsDetectionView } from '../detection-view.js';
import {
  containsSensitiveData,
  redactSensitive,
  redactSensitiveDetailed,
} from '../redact-sensitive.js';

/*
 * SECRET-MASK-3, from Claude pre-check PC7 on #514. Every value here is an
 * obviously fake, credential-SHAPED string; test names carry the family, the
 * character class and the position, never the value.
 */

const SENTINEL = '[redacted]';

const HIDDEN: readonly (readonly [name: string, mark: string])[] = [
  ['zero-width space', '\u200B'],
  ['word joiner', '\u2060'],
  ['soft hyphen', '\u00AD'],
  ['combining acute accent', '\u0301'],
  ['variation selector 16', '\uFE0F'],
  ['zero-width joiner', '\u200D'],
];

interface Family {
  readonly name: string;
  readonly pattern: string;
  /** The credential as a reader sees it. */
  readonly key: string;
  /** Where the secret starts in `key`, after any label kept by design. */
  readonly secretFrom: number;
}

const FAMILIES: readonly Family[] = [
  { name: 'sk- key', pattern: 'provider_key', key: 'sk-test-Q7mZ4kWp9Rt2Xv8Ln3Hc', secretFrom: 3 },
  { name: 'pk- key', pattern: 'provider_key', key: 'pk-test-Bq4Nz8Tw2Yd6Jm1Rs5', secretFrom: 3 },
  {
    name: 'ghp_ token',
    pattern: 'github_token',
    key: 'ghp_testQ7mZ4kWp9Rt2Xv8Ln3HcAb',
    secretFrom: 4,
  },
  {
    name: 'github_pat_ token',
    pattern: 'github_token',
    key: 'github_pat_testQ7mZ4kWp9Rt2Xv8Ln3',
    secretFrom: 11,
  },
  { name: 'xoxb- token', pattern: 'slack_token', key: 'xoxb-1234-test-Q7mZ4kWp9Rt', secretFrom: 5 },
  { name: 'AKIA key id', pattern: 'aws_access_key_id', key: 'AKIATESTQ7MZ4KWP9RT2', secretFrom: 4 },
  {
    name: 'JWT',
    pattern: 'jwt',
    key: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjbGVhbmluZyJ9.dGVzdHNpZ25hdHVyZTAx',
    secretFrom: 3,
  },
  { name: 'bearer header', pattern: 'bearer', key: 'Bearer cafe.orders.Q7mZ4kWp9', secretFrom: 7 },
];

const POSITIONS: readonly (readonly [
  name: string,
  place: (key: string, mark: string) => string,
])[] = [
  ['glued to the word before', (key, mark) => `Ref${mark}${key} please`],
  ['glued to the word after', (key, mark) => `Use ${key}${mark}Ref please`],
  ['glued on both sides', (key, mark) => `Ref${mark}${key}${mark}Ref`],
];

const READER_VIEW = /[\p{Cf}\p{DI}\p{M}]/gu;
const FRAGMENT_LENGTH = 6;

/** Where the first FRAGMENT_LENGTH piece of `secret` still readable in `text` starts, or null. */
function leftoverFragment(text: string, secret: string): number | null {
  const visible = text.replace(READER_VIEW, '');
  for (let start = 0; start + FRAGMENT_LENGTH <= secret.length; start += 1) {
    if (visible.includes(secret.slice(start, start + FRAGMENT_LENGTH))) return start;
  }
  return null;
}

describe('a split key glued to a word by a hidden character is masked (SECRET-MASK-3)', () => {
  const cases = FAMILIES.flatMap((family) =>
    HIDDEN.flatMap(([character, mark]) =>
      POSITIONS.map(([position, place]) => ({ family, character, mark, position, place }))
    )
  );

  it.each(cases)('$family.name split and $position by a $character', ({ family, mark, place }) => {
    const secret = family.key.slice(family.secretFrom);
    const middle = family.secretFrom + Math.floor(secret.length / 2);
    const text = place(`${family.key.slice(0, middle)}${mark}${family.key.slice(middle)}`, mark);

    expect(containsSensitiveData(text).matched).toContain(family.pattern);

    const outcome = redactSensitiveDetailed(text);
    expect(outcome.patterns).toContain(family.pattern);
    expect(outcome.value).toContain(SENTINEL);
    expect(leftoverFragment(outcome.value, secret)).toBeNull();
    expect(redactSensitiveDetailed(outcome.value).redacted).toBe(false);
  });

  it('keeps the glued word when the key ends where the reader sees it end', () => {
    const key = 'AKIATESTQ7MZ4KWP9RT2';
    const text = `Use ${key.slice(0, 10)}\u200B${key.slice(10)}\u200BRef please`;

    expect(redactSensitive(text)).toBe(`Use ${SENTINEL}\u200BRef please`);
  });

  it('does not start a match inside an ordinary glued word', () => {
    const text = 'Ref\u200Btokens\u200Bare\u200Bbooked for the cafe on Friday';

    expect(containsSensitiveData(text).hit).toBe(false);
    expect(redactSensitive(text)).toBe(text);
  });
});

/*
 * The PEM pattern's lazy body used to rescan to the end of the text once per
 * BEGIN header with no END after it. `requires` skipped the pattern when the
 * text held no `-----END` at all, but an END the plain text cannot see (split
 * by a hidden character), an END before the headers, or any character outside
 * Latin-1 put it back on the slow path: about 390 ms at 64 KiB, and twice that
 * when both passes ran. Measured as in `redact-sensitive-hidden-characters`:
 * fastest of nine after warm-up.
 */
describe('the PEM scan stays linear at the 64 KiB ceiling (SECRET-MASK-3)', () => {
  const MAX_CONTENT_BYTES = 64 * 1024;
  const BUDGET_MS = 20;
  const begins = (count: number): string => '-----BEGIN PRIVATE KEY-----'.repeat(count);
  const bestCostMs = (work: () => void): number => {
    for (let index = 0; index < 3; index += 1) work();
    const samples: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      const started = performance.now();
      work();
      samples.push(performance.now() - started);
    }
    return Math.min(...samples);
  };

  const shapes = (
    [
      ['a split END, then BEGIN headers', `-----E\u200BND PRIVATE KEY-----${begins(2420)}`],
      ['a WJ-split END, then BEGIN headers', `-----EN\u2060D PRIVATE KEY-----${begins(2420)}`],
      ['BEGIN headers, then a split END', `${begins(2420)}-----E\u200BND`],
      ['BEGIN headers, then a plain END', `${begins(2420)}-----END`],
      ['an emoji, BEGIN headers, then a plain END', `\u{1F9F9}${begins(2420)}-----END`],
      [
        'a plain END, BEGIN headers, then an emoji',
        `-----END PRIVATE KEY-----${begins(2420)}\u{1F9F9}`,
      ],
      ['an emoji and a joiner, BEGIN headers, then END', `\u{1F9F9}\u200B${begins(2420)}-----END`],
    ] satisfies readonly (readonly [name: string, text: string])[]
  ).map(([name, text]) => [name, text.slice(0, MAX_CONTENT_BYTES)] as const);

  it.each(shapes)('detection on %s stays under the budget', (_name, text) => {
    expect(containsSensitiveData(text).matched).not.toContain('pem_private_key');
    expect(bestCostMs(() => containsSensitiveData(text))).toBeLessThan(BUDGET_MS);
  });

  it.each(shapes)('masking on %s stays under the budget', (_name, text) => {
    expect(bestCostMs(() => redactSensitive(text))).toBeLessThan(BUDGET_MS);
  });

  // The pattern the scan replaced, kept here as the reference for its matches.
  const LAZY_PEM =
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/gu;
  const body = 'QUJDREVGR0hJSktM\nTU5PUFFSU1RVVldY';
  const block = (kind = '') =>
    `-----BEGIN ${kind}PRIVATE KEY-----\n${body}\n-----END ${kind}PRIVATE KEY-----`;

  it.each([
    ['one block', `Server setup:\n${block()}\nthanks`],
    ['two blocks', `${block('RSA ')}\nand\n${block('EC ')}`],
    ['a BEGIN with no END before a block', `-----BEGIN PRIVATE KEY-----\nnotes\n${block()}`],
    ['two BEGINs sharing one END', `-----BEGIN PRIVATE KEY-----\n${block()}`],
    ['an END before any BEGIN', `-----END PRIVATE KEY-----\n${block()}\ndone`],
    ['a block, then a BEGIN with no END', `${block()}\n-----BEGIN PRIVATE KEY-----\nthe rest`],
    ['mismatched kinds', `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END EC PRIVATE KEY-----`],
    ['no END at all', `-----BEGIN PRIVATE KEY-----\n${body}\nthe end`],
  ])('masks %s exactly as the lazy pattern matched it', (_name, text) => {
    LAZY_PEM.lastIndex = 0;
    const reference = text.replace(LAZY_PEM, SENTINEL);
    expect(redactSensitive(text)).toBe(reference);
    expect(containsSensitiveData(text).matched.includes('pem_private_key')).toBe(
      reference !== text
    );
  });
});

describe('no-break spaces alone do not build the view (SECRET-MASK-3)', () => {
  const text =
    'Table for 4\u00A0people at 7\u202Fpm, room\u2007B, my password is\u00A0Harbour-lane-2026';

  it('takes the one plain pass', () => {
    expect(needsDetectionView(text)).toBe(false);
  });

  it('masks exactly as before', () => {
    expect(redactSensitiveDetailed(text)).toEqual({
      value: 'Table for 4\u00A0people at 7\u202Fpm, room\u2007B, my password is\u00A0[redacted]',
      redacted: true,
      patterns: ['credential_prose'],
    });
    expect(containsSensitiveData(text).matched).toEqual(['credential_prose']);
  });

  it('still builds the view when a character it drops is present', () => {
    expect(needsDetectionView('Table\u00A0for four\u200B')).toBe(true);
    expect(needsDetectionView('Cafe\u0301s menu')).toBe(true);
    expect(needsDetectionView('Cafe\u0301 menu')).toBe(false);
  });
});

describe('markerTolerant (SECRET-MASK-3)', () => {
  const MARK = BOUNDARY_MARKER;
  const samples = [
    /\b[sprk]k-[A-Za-z0-9_-]{16,}\b/gu,
    /\bAKIA[0-9A-Z]{16}\b/gu,
    /\b(password|pwd|api[_-]?key)\b(\s*[=:]\s*)("[^"]+"|[^\s"',]+)/giu,
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/gu,
  ];
  const texts = [
    'Key sk-test-Q7mZ4kWp9Rt2Xv8Ln3Hc ok, and AKIATESTQ7MZ4KWP9RT2 too',
    'password = "Winter bookings" and api-key: cafe-orders-2026, pwd=x',
    '-----BEGIN RSA PRIVATE KEY----- and -----BEGIN PRIVATE KEY-----',
    'nothing to see in the cafe menu for Friday',
  ];

  it.each(samples)('matches exactly as %s does on text without markers', (pattern) => {
    const tolerant = markerTolerant(pattern);
    for (const text of texts) {
      expect([...text.matchAll(tolerant)].map((m) => [m.index, ...m])).toEqual(
        [...text.matchAll(pattern)].map((m) => [m.index, ...m])
      );
    }
  });

  it('joins across a marker inside a key and breaks at one before it', () => {
    const tolerant = markerTolerant(/\bAKIA[0-9A-Z]{16}\b/gu);
    const text = `Ref${MARK}AKIATEST${MARK}Q7MZ4KWP9RT2${MARK}Ref`;
    const match = tolerant.exec(text);

    expect(match?.index).toBe(4);
    expect(match?.[0].replaceAll(MARK, '')).toBe('AKIATESTQ7MZ4KWP9RT2');
  });

  it('refuses a construct it does not know, when the module loads', () => {
    expect(() => markerTolerant(/(?=a)b/u)).toThrow(/unsupported/u);
    expect(() => markerTolerant(/^a/u)).toThrow(/unsupported/u);
  });
});

describe('the marker-tolerant view stays linear (SECRET-MASK-3)', () => {
  // Every other character hidden between word characters: the most markers a
  // view can hold, and so the most boundaries the patterns can start at.
  const saturated = (size: number): string => 'a\u200B'.repeat(size / 2);
  const bestCostMs = (work: () => void): number => {
    for (let index = 0; index < 3; index += 1) work();
    const samples: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      const started = performance.now();
      work();
      samples.push(performance.now() - started);
    }
    return Math.min(...samples);
  };

  it('costs about four times as much at 64 KiB as at 16 KiB, not sixteen', () => {
    const small = saturated(16 * 1024);
    const large = saturated(64 * 1024);
    const smallMs = bestCostMs(() => redactSensitive(small));
    const largeMs = bestCostMs(() => redactSensitive(large));
    // Linear measures about 4x; a rescan per marker would measure 16x.
    expect(largeMs).toBeLessThan(Math.max(smallMs, 0.05) * 8);
  });
});
