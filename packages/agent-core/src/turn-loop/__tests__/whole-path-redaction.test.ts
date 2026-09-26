// PRIV-1: a private path is hidden WHOLE on every durable and public record.
// The old single-token pattern stopped at the first space, so
// "/Users/jo/Work/Coffee Cart Sales Tracker.xlsx" was stored in the public
// stream as "[REDACTED_PATH] Cart Sales Tracker.xlsx" — the rest of the file
// name leaked. These cases drive the sanitizer's two passes directly.

import { describe, expect, it } from 'vitest';

import { sanitizeDurableModelValue, sanitizePublicModelValue } from '../model-step-sanitizer.js';

/** A public tool-output chunk carrying `text`, which is NOT prose (replay payload). */
function publicToolText(text: string): string {
  const sanitized = sanitizePublicModelValue({
    type: 'tool-output-available',
    toolCallId: 'call-1',
    output: { text },
  }) as { readonly output: { readonly text: string } };
  return sanitized.output.text;
}

/** A public tool-input chunk carrying one `path` argument. */
function publicToolPath(path: string): string {
  const sanitized = sanitizePublicModelValue({
    type: 'tool-input-available',
    toolCallId: 'call-1',
    toolName: 'fs.write_sheet',
    input: { path },
  }) as { readonly input: { readonly path: string } };
  return sanitized.input.path;
}

describe('whole-value path redaction', () => {
  it.each([
    ['a macOS path with spaces', '/Users/jo/Work/Coffee Cart Sales Tracker.xlsx'],
    ['a Windows path with spaces', 'C:\\Users\\Jo Smith\\a b.docx'],
    ['a home-relative path', '~/Documents/Q3 plan.md'],
    ['a mounted volume', '/Volumes/Backup Disk/Photos 2024/beach day.jpg'],
    ['a Linux mount', '/mnt/shared drive/notes'],
    ['a directory with a trailing space-separated word', '/Users/jo/My Files'],
  ])('hides %s whole on the public pass', (_shape, path) => {
    expect(publicToolPath(path)).toBe('[REDACTED_PATH]');
  });

  it('hides a spaced path whole on the durable pass outside a replay payload', () => {
    const sanitized = sanitizeDurableModelValue({
      title: '/Users/jo/Work/Coffee Cart Sales Tracker.xlsx',
    }) as { readonly title: string };
    expect(sanitized.title).toBe('[REDACTED_PATH]');
  });

  it('hides every entry of a paths[] argument whole', () => {
    const sanitized = sanitizePublicModelValue({
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'fs.read',
      input: { paths: ['/Users/jo/a b.txt', '/tmp/x y/z.csv'] },
    }) as { readonly input: { readonly paths: readonly string[] } };
    expect(sanitized.input.paths).toEqual(['[REDACTED_PATH]', '[REDACTED_PATH]']);
  });

  it('leaves a bare file name alone: it is not a private path', () => {
    expect(publicToolPath('Coffee Cart Sales Tracker.xlsx')).toBe('Coffee Cart Sales Tracker.xlsx');
    const listing = sanitizePublicModelValue({
      type: 'tool-output-available',
      toolCallId: 'call-1',
      output: { entries: [{ name: 'Coffee Cart Sales Tracker.xlsx', kind: 'file' }] },
    }) as { readonly output: { readonly entries: readonly { readonly name: string }[] } };
    expect(listing.output.entries[0]?.name).toBe('Coffee Cart Sales Tracker.xlsx');
  });

  it('leaves a relative path alone', () => {
    expect(publicToolPath('reports/Q3 summary.pdf')).toBe('reports/Q3 summary.pdf');
  });

  it('never touches a durable replay payload: it re-dispatches byte for byte', () => {
    const input = { path: '/Users/jo/Work/Coffee Cart Sales Tracker.xlsx' };
    const sanitized = sanitizeDurableModelValue({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'fs.write_sheet',
      input,
    }) as { readonly input: unknown };
    expect(sanitized.input).toEqual(input);
  });
});

describe('inline path redaction in non-prose text', () => {
  it('ends the match at the extension and keeps the rest of the sentence', () => {
    expect(publicToolText('Saved to /Users/jo/My Files/Q3 report.pdf, then emailed it.')).toBe(
      'Saved to [REDACTED_PATH], then emailed it.'
    );
  });

  it('keeps ordinary words after a path', () => {
    expect(publicToolText('saved /Users/jo/Documents/report.csv and emailed it')).toBe(
      'saved [REDACTED_PATH] and emailed it'
    );
  });

  it('ends the match at a double space', () => {
    expect(publicToolText('wrote /Users/jo/My Files/a b.txt  next step done')).toBe(
      'wrote [REDACTED_PATH]  next step done'
    );
  });

  it('ends the match at a sentence break', () => {
    expect(publicToolText('Could not read /tmp/run 1/out file.log. Retrying now')).toBe(
      'Could not read [REDACTED_PATH]. Retrying now'
    );
  });

  it('ends the match at a closing quote or bracket', () => {
    expect(publicToolText("open '/Users/jo/My Files/Q3 report' failed")).toBe(
      "open '[REDACTED_PATH]' failed"
    );
    expect(publicToolText('(see /Users/jo/My Files/Q3 report) for details')).toBe(
      '(see [REDACTED_PATH]) for details'
    );
  });

  it('ends the match at a folder separator', () => {
    expect(publicToolText('listing /Users/jo/My Files/ took 3 seconds')).toBe(
      'listing [REDACTED_PATH] took 3 seconds'
    );
  });

  it('stops at a newline', () => {
    expect(publicToolText('/Users/jo/a b.txt\nsecond line')).toBe('[REDACTED_PATH]\nsecond line');
  });

  it('redacts two paths separately and keeps the word between them', () => {
    expect(publicToolText('copied /Users/jo/a b.txt to /tmp/c d.txt')).toBe(
      'copied [REDACTED_PATH] to [REDACTED_PATH]'
    );
  });

  it('still hides a space-free path followed by words, as before', () => {
    expect(publicToolText('failed at /Users/jo/folder/file today')).toBe(
      'failed at [REDACTED_PATH] today'
    );
  });
});

describe('the prose exemption (F-67) is unchanged', () => {
  it('leaves a path in public prose alone', () => {
    const prose = 'I saved it to /Users/jo/Work/Coffee Cart Sales Tracker.xlsx for you.';
    const sanitized = sanitizePublicModelValue({ type: 'text-delta', id: 't', delta: prose }) as {
      readonly delta: string;
    };
    expect(sanitized.delta).toBe(prose);
  });
});

describe('linear time (D-18)', () => {
  it.each([
    ['one root then single-spaced words', `/Users/${'ab '.repeat(3_333)}`],
    ['roots glued together', '/tmp/'.repeat(2_000)],
    ['spaced roots', '/tmp/a '.repeat(1_428)],
    ['dots with no extension end', `/Users/jo/${'a.'.repeat(5_000)}`],
    ['brackets and quotes', `/Users/${"a) b' ".repeat(1_666)}`],
  ])('sanitizes a 10,000-character adversarial string (%s) quickly', (_shape, raw) => {
    const value = raw.slice(0, 10_000).padEnd(10_000, 'x');
    const started = performance.now();
    for (let index = 0; index < 20; index += 1) publicToolText(`x ${value}`);
    // Twenty passes over 10k chars each: linear work takes a few ms; the
    // polynomial shapes this guards against take seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
