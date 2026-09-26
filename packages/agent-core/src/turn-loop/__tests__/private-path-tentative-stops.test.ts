// PRIV-2: inside error text and tool output, a stop that can also sit INSIDE a
// file name (", ", ". " before a capital, a double space, or a last name part
// with nothing to end on) is only tentative. PRIV-1 ended the path there, so
// "open /Users/jo/My Documents" became "open [REDACTED_PATH] Documents". Now the
// match runs on to the next hard stop (line break, quote or backtick, closer,
// end of value). The assistant's own prose keeps PRIV-1's rules (F-67).

import { describe, expect, it } from 'vitest';

import { redactProviderErrorMessage } from '../model-failure-log.js';
import { sanitizeDurableModelValue, sanitizePublicModelValue } from '../model-step-sanitizer.js';
import { type PathScanMeter, redactPrivatePaths } from '../private-path-redaction.js';

const P = '[REDACTED_PATH]';

/** A public tool-output chunk's `text`: a replay payload, so NOT prose. */
function publicToolText(text: string): string {
  const sanitized = sanitizePublicModelValue({
    type: 'tool-output-available',
    toolCallId: 'call-1',
    output: { text },
  }) as { readonly output: { readonly text: string } };
  return sanitized.output.text;
}

/** A durable non-prose field, as a receipt summary is stored. */
function durableSummary(summary: string): string {
  return (sanitizeDurableModelValue({ summary }) as { readonly summary: string }).summary;
}

/** The assistant's own prose on the durable pass: the one place prose paths still redact. */
function durableProse(text: string): string {
  return (sanitizeDurableModelValue({ type: 'text', text }) as { readonly text: string }).text;
}

/** The streamed prose the renderer shows: exempt from path redaction (F-67). */
function publicProse(delta: string): string {
  return (
    sanitizePublicModelValue({ type: 'text-delta', id: 't', delta }) as { readonly delta: string }
  ).delta;
}

// Each leak R2 found in #421, with what PRIV-1 still produces for prose.
const LEAKS = [
  ['an extensionless last name with a space', 'open /Users/jo/My Documents', `open ${P} Documents`],
  [
    'a comma inside the name',
    'could not open /Users/jo/Invoice, March.pdf',
    `could not open ${P} March.pdf`,
  ],
  [
    'a full stop and a capital inside the name',
    'could not open /Users/jo/Final v2. Draft.docx',
    `could not open ${P} v2. Draft.docx`,
  ],
  [
    'a double space inside the name',
    'could not open /Users/jo/My  File.txt',
    `could not open ${P}  File.txt`,
  ],
  [
    'a spaced name that ends at a line break',
    'could not open /Users/jo/a b\nretrying',
    `could not open ${P} b\nretrying`,
  ],
] as const;

const HIDDEN = {
  'open /Users/jo/My Documents': `open ${P}`,
  'could not open /Users/jo/Invoice, March.pdf': `could not open ${P}`,
  'could not open /Users/jo/Final v2. Draft.docx': `could not open ${P}`,
  'could not open /Users/jo/My  File.txt': `could not open ${P}`,
  'could not open /Users/jo/a b\nretrying': `could not open ${P}\nretrying`,
} as const;

describe('no file-name word leaks past a hidden path in a non-prose field', () => {
  it.each(LEAKS)('hides all of %s in tool output', (_shape, raw) => {
    expect(publicToolText(raw)).toBe(HIDDEN[raw]);
  });

  it.each(LEAKS)('hides all of %s in a durable record', (_shape, raw) => {
    expect(durableSummary(raw)).toBe(HIDDEN[raw]);
  });

  it('hides all of the name in a provider error line', () => {
    expect(redactProviderErrorMessage('could not open /Users/jo/My Documents')).toBe(
      `could not open ${P}`
    );
  });

  it('hides a name that goes on after a folder separator', () => {
    expect(publicToolText('could not open /Users/jo/a b/Invoice, March.pdf')).toBe(
      `could not open ${P}`
    );
  });
});

describe('prose keeps the PRIV-1 rules (F-67)', () => {
  it.each(LEAKS)('durable prose with %s is redacted exactly as before', (_shape, raw, priv1) => {
    expect(durableProse(raw)).toBe(priv1);
  });

  it.each(LEAKS)('public prose with %s is left alone', (_shape, raw) => {
    expect(publicProse(raw)).toBe(raw);
  });
});

describe('words after a path that visibly ended are kept', () => {
  it.each([
    ["saved '/Users/jo/a b/report.csv' and emailed it", `saved '${P}' and emailed it`],
    ['open "/Users/jo/My Documents" failed', `open "${P}" failed`],
    ['open (/Users/jo/My Documents) failed', `open (${P}) failed`],
    ['open `/Users/jo/My Documents` failed', `open \`${P}\` failed`],
    ['could not open /Users/jo/My Documents\nretrying', `could not open ${P}\nretrying`],
    ['saved /Users/jo/a b/report.csv and emailed it', `saved ${P} and emailed it`],
    [
      'Saved to /Users/jo/My Files/Q3 report.pdf, then emailed it.',
      `Saved to ${P}, then emailed it.`,
    ],
    ['saved /Users/jo/report.pdf, then emailed it.', `saved ${P} then emailed it.`],
    ['listing /Users/jo/My Files/ took 3 seconds', `listing ${P} took 3 seconds`],
  ])('%s', (raw, expected) => {
    expect(publicToolText(raw)).toBe(expected);
  });
});

describe('linear scan (D-18), counted rather than timed', () => {
  // Each family is a head followed by a unit repeated to the size under test.
  const FAMILIES = [
    ['one root then single-spaced words', '/Users/', 'ab '],
    ['roots glued together', '', '/tmp/'],
    ['spaced roots', '', '/tmp/a '],
    ['spaced roots with no end', '', '/tmp/a b '],
    ['dots with no extension end', '/Users/jo/', 'a.'],
    ['brackets and quotes', '/Users/', "a) b' "],
    ['commas inside names', '', '/tmp/a, b '],
    ['double spaces', '', '/tmp/a  b '],
    ['punctuation after an extension', '', '/tmp/a.b,,,,,, x '],
    ['spans past the cap', '', `/tmp/${'w '.repeat(600)}\n`],
  ] as const;

  it.each(FAMILIES)('examines each character at most about twice (%s)', (_shape, head, unit) => {
    for (const stops of ['prose', 'record'] as const) {
      for (const size of [10_000, 100_000]) {
        const body = `${head}${unit.repeat(Math.ceil(size / unit.length))}`.slice(0, size);
        const value = `x ${body}`;
        const meter: PathScanMeter = { steps: 0 };
        redactPrivatePaths(value, stops, meter);
        expect(meter.steps).toBeGreaterThan(0);
        expect(meter.steps).toBeLessThanOrEqual(2 * value.length);
      }
    }
  });
});
