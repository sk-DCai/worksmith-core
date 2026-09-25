// What `fs.read` hands the model from a file's text (L2-4).
//
// History is append-only now, so whatever a read returns is re-sent on every
// later step and turn. A read therefore gets the same bound a spilled tool
// result does: a file over the limit comes back as a head+tail excerpt that says
// which lines it left out, and any part of it can then be read by line range
// (1-based, inclusive). A range read is bounded by the same limit and says where
// it stopped, so it never spills and never floods.

import {
  headTailPreview,
  omittedLines,
  SPILL_MAX_INLINE_BYTES,
  utf8ByteLength,
} from '../../spill/policy.js';

/** The most text one read returns, in UTF-8 bytes: the spill cap, so the two agree. */
export const READ_LIMIT_BYTES = SPILL_MAX_INLINE_BYTES;

export interface ReadRange {
  readonly startLine?: number;
  readonly endLine?: number;
}

/** What the model receives besides `ok` and `path`. */
export type ReadView =
  | { readonly contents: string }
  | {
      readonly contents: string;
      readonly totalLines: number;
      /** Present on a range read: the lines actually returned. */
      readonly startLine?: number;
      readonly endLine?: number;
      readonly notice: string;
    };

/** The model-facing view of `text` for one read, bounded by `limitBytes`. */
export function readView(
  text: string,
  range: ReadRange,
  limitBytes: number = READ_LIMIT_BYTES
): ReadView {
  if (range.startLine === undefined && range.endLine === undefined) {
    return wholeFile(text, limitBytes);
  }
  return lineRange(text, range, limitBytes);
}

function wholeFile(text: string, limitBytes: number): ReadView {
  if (utf8ByteLength(text) <= limitBytes) return { contents: text };
  const preview = headTailPreview(text, limitBytes);
  const lines = omittedLines(text, preview);
  return {
    contents: preview.text,
    totalLines: lines.total,
    notice: `Excerpt: ${preview.omittedBytes} bytes (about lines ${lines.from}–${lines.to} of ${lines.total}) left out of the middle. Read any part with startLine and endLine.`,
  };
}

function lineRange(text: string, range: ReadRange, limitBytes: number): ReadView {
  const lines = text.split('\n');
  const totalLines = lines.length;
  const startLine = Math.max(1, range.startLine ?? 1);
  const lastWanted = Math.min(totalLines, range.endLine ?? totalLines);
  if (startLine > lastWanted) {
    return {
      contents: '',
      totalLines,
      notice: `No lines in that range; the file has ${totalLines} lines.`,
    };
  }
  const kept: string[] = [];
  let spent = 0;
  for (let line = startLine; line <= lastWanted; line += 1) {
    const value = lines[line - 1] ?? '';
    const cost = utf8ByteLength(value) + (kept.length > 0 ? 1 : 0);
    if (spent + cost > limitBytes) {
      if (kept.length === 0) return overlongLine(value, line, totalLines, limitBytes);
      break;
    }
    kept.push(value);
    spent += cost;
  }
  const endLine = startLine + kept.length - 1;
  return {
    contents: kept.join('\n'),
    totalLines,
    startLine,
    endLine,
    notice:
      endLine < lastWanted
        ? `Lines ${startLine}–${endLine} of ${totalLines}; stopped at the read limit. Continue with startLine ${endLine + 1}.`
        : `Lines ${startLine}–${endLine} of ${totalLines}.`,
  };
}

/** One line longer than the whole limit (a minified bundle): its start, and a note. */
function overlongLine(value: string, line: number, totalLines: number, limitBytes: number) {
  const bytes = new TextEncoder().encode(value).subarray(0, limitBytes);
  const contents = new TextDecoder().decode(bytes).replace(/�$/u, '');
  return {
    contents,
    totalLines,
    startLine: line,
    endLine: line,
    notice: `Line ${line} of ${totalLines} is longer than the read limit; only its start is shown.`,
  };
}
