/**
 * The spill policy — the decision half of §3.2-8 (`plan §7 W0b`).
 *
 * Ported from deepseek-harness@47f9438 `packages/spill/spill-policy/src/index.ts`:
 * the half-head/half-tail preview at :95-102, the notice-byte RESERVATION inside
 * the cap at :163-187, the `read` exemption at :196-197, and the best-effort
 * contract at :33-35. The 50 KB cap is their deployment's configuration
 * (`packages/bundle/base/cordis.patch.yml:352 maxInlineBytes: 50000`).
 *
 * We have no bound on tool-result size today: one `fs.search` over a large tree,
 * one `shell.run` that prints a build log, or one capability call that returns a
 * provider's whole JSON page goes into the model's context verbatim, is re-sent
 * with every subsequent step of the turn, and is billed again each time.
 *
 * The contract, in the order it matters:
 *
 * 1. A result whose model-visible serialization exceeds the cap keeps a
 *    head+tail excerpt inline plus a pointer, and its FULL text goes to a file
 *    in the agent's workspace (`work/.worksmith/outputs/<task>/<call>.<ext>`,
 *    L2-4) that the model can read back in pieces with `fs.read`'s
 *    `startLine`/`endLine`. Sized ONCE, on arrival: the excerpt is what the
 *    ledger records and every later step and turn replays.
 * 2. The pointer's bytes are RESERVED INSIDE the cap — priced at the worst-case
 *    omission so the reservation is always an upper bound. A naive preview
 *    that spent the whole budget and then appended the pointer would exceed the
 *    documented cap, and for a marginally-oversized result could come out LARGER
 *    than the original.
 * 3. `read`-family tools are exempt: `fs.read` bounds itself (an excerpt of a
 *    large file, or the range asked for), so a read never spills again.
 * 4. A spill never fails the call. No store, or a store that cannot write,
 *    still bounds the result — append-only history re-sends it on every later
 *    step — and the pointer says the full output was not kept. Only a value
 *    that will not serialize, or a cap too small for any excerpt, stays inline.
 */

import type { SpillRef, SpillStore } from './local-store.js';

/**
 * Model-facing cap for one tool result, in UTF-8 bytes: about 8 000 tokens at
 * the 4-characters-per-token estimate (`token-estimate.ts`). L2-4 lowered it
 * from 50 KB because history is now append-only: every byte kept here is
 * re-sent on every later step and turn, and the full output is one `fs.read`
 * away.
 */
export const SPILL_MAX_INLINE_BYTES = 32_000;

/** Depth and node ceilings for the value walk — a tool result is data, never trusted shape. */
const MAX_WALK_DEPTH = 8;
const MAX_WALK_NODES = 5_000;

/** How many times the replacement is re-costed before the policy gives up and keeps the original. */
const MAX_FIT_ATTEMPTS = 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The transform applied to one tool result; `wrapToolsWithToolFinishCallback` consumes it. */
export type ToolResultSpill = (
  toolName: string,
  result: unknown,
  toolCallId: string
) => Promise<unknown>;

export interface SpillLogger {
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface CreateToolResultSpillOptions {
  /** Where full outputs go. Absent, results are still bounded and say nothing was kept. */
  readonly store?: SpillStore;
  /** Inline cap in UTF-8 bytes; defaults to {@link SPILL_MAX_INLINE_BYTES}. */
  readonly maxInlineBytes?: number;
  readonly logger?: SpillLogger;
}

/**
 * `read`-family tools are exempt. A spilled result names a file; if the tool
 * that reads files were itself spillable, a large read would spill, the model
 * would be told to read the spill file, and that read would spill again. The
 * read tools bound themselves instead (`fs.read`'s excerpt and range reads).
 * Matched on the last dotted segment so `fs.read` and a future `docs.read` are
 * both covered without matching `fs.read_only_something`.
 */
export function isSpillExemptTool(toolName: string): boolean {
  const segment = toolName.slice(toolName.lastIndexOf('.') + 1);
  return segment === 'read';
}

/** UTF-8 byte length of a string. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export interface HeadTailPreview {
  readonly text: string;
  readonly omittedBytes: number;
  /** Where the head ends in `text` (UTF-16 units); the tail follows. */
  readonly headLength: number;
}

/**
 * Split `budgetBytes` across the two ends of `text` — ceil to the head, floor to
 * the tail (donor :95-102). Each cut is trimmed to a UTF-8 boundary so the
 * preview never introduces a replacement character, and the reported omission is
 * measured against the bytes ACTUALLY kept, so a notice built from it is never a
 * lie about how much was dropped.
 */
export function headTailPreview(text: string, budgetBytes: number): HeadTailPreview {
  const bytes = encoder.encode(text);
  const budget = Math.max(0, Math.floor(budgetBytes));
  if (bytes.byteLength <= budget) return { text, omittedBytes: 0, headLength: text.length };
  const head = trimTrailingPartialUtf8(bytes.subarray(0, Math.ceil(budget / 2)));
  const tailStart = bytes.byteLength - Math.floor(budget / 2);
  const tail = trimLeadingContinuationUtf8(bytes.subarray(tailStart));
  const headText = decoder.decode(head);
  return {
    text: headText + decoder.decode(tail),
    omittedBytes: bytes.byteLength - head.byteLength - tail.byteLength,
    headLength: headText.length,
  };
}

/** Which lines of the full text an excerpt leaves out, 1-based and inclusive. */
export interface OmittedLines {
  readonly from: number;
  readonly to: number;
  readonly total: number;
}

/** The lines of `text` a head+tail `preview` of it leaves out. */
export function omittedLines(text: string, preview: HeadTailPreview): OmittedLines {
  const total = lineCount(text);
  const from = lineCount(preview.text.slice(0, preview.headLength));
  const to = total - lineCount(preview.text.slice(preview.headLength)) + 1;
  return { from, to: Math.max(from, to), total };
}

function lineCount(text: string): number {
  let count = 1;
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count += 1;
  return count;
}

/**
 * The pointer appended to an excerpt. App-authored; never provider text. With a
 * locator it says how to read the rest; without one it says nothing was kept.
 */
export function spillNotice(omittedBytes: number, lines: OmittedLines, locator?: string): string {
  const where = `${omittedBytes} bytes (about lines ${lines.from}–${lines.to} of ${lines.total}) left out of the middle`;
  return locator === undefined
    ? `(Excerpt: ${where}. The full output could not be saved.)`
    : `(Excerpt: ${where}. The full output is saved at ${locator}; read any part with fs.read and startLine/endLine.)`;
}

/**
 * Build the tool-result transform. Returns a function that leaves every
 * within-cap and every exempt result exactly as it was.
 */
export function createToolResultSpill(options: CreateToolResultSpillOptions): ToolResultSpill {
  const maxInlineBytes = options.maxInlineBytes ?? SPILL_MAX_INLINE_BYTES;
  return async (toolName, result, toolCallId) => {
    if (!Number.isInteger(maxInlineBytes) || maxInlineBytes <= 0) return result;
    if (isSpillExemptTool(toolName)) return result;
    try {
      const spilled = await spillOversizedResult({
        value: result,
        callId: toolCallId,
        save: async (text, extension) => {
          if (options.store === undefined) return undefined;
          try {
            return await options.store.saveText({ callId: toolCallId, extension, text });
          } catch (cause) {
            // The excerpt still ships; only the pointer changes (contract 4).
            options.logger?.warn('tool result spill failed', {
              toolName,
              errorCode: 'spill_failed',
              errorName: cause instanceof Error ? cause.name : 'unknown',
            });
            return undefined;
          }
        },
        maxInlineBytes,
      });
      return spilled === undefined ? result : spilled.replaced;
    } catch (cause) {
      // A value that will not serialize, or anything else unexpected: keep it.
      options.logger?.warn('tool result spill failed', {
        toolName,
        errorCode: 'spill_failed',
        errorName: cause instanceof Error ? cause.name : 'unknown',
      });
      return result;
    }
  };
}

async function spillOversizedResult(input: {
  readonly value: unknown;
  readonly callId: string;
  readonly save: (text: string, extension: 'txt' | 'json') => Promise<SpillRef | undefined>;
  readonly maxInlineBytes: number;
}): Promise<{ readonly replaced: unknown } | undefined> {
  const serialized = serialize(input.value);
  // An async iterable, a function, or anything else that will not serialize is
  // not a model-visible payload this policy can measure — leave it alone.
  if (serialized === undefined) return undefined;
  const totalBytes = utf8ByteLength(serialized);
  if (totalBytes <= input.maxInlineBytes) return undefined;

  // Prefer bounding the ONE oversized string in place, so the surrounding shape
  // survives; fall back to collapsing the whole result to bounded text.
  const leaf = largestStringLeaf(input.value);
  const inPlace =
    leaf !== null && utf8ByteLength(leaf.text) > totalBytes - input.maxInlineBytes ? leaf : null;
  const target = inPlace === null ? serialized : inPlace.text;

  const ref = await input.save(target, inPlace === null ? 'json' : 'txt');

  const fitted = fitReplacement({
    value: input.value,
    path: inPlace?.path ?? null,
    target,
    ref,
    maxInlineBytes: input.maxInlineBytes,
  });
  if (fitted !== undefined) return fitted;
  // No in-place replacement fits; try the whole-result envelope before giving up
  // (a deep, wide result can be over the cap without any single string
  // dominating it, and the envelope's only fixed cost is two quote characters).
  // The saved file then holds the string, which is still the whole payload.
  if (inPlace === null) return undefined;
  return fitReplacement({
    value: input.value,
    path: null,
    target: serialized,
    ref,
    maxInlineBytes: input.maxInlineBytes,
  });
}

/**
 * Compose preview + pointer within the cap and prove it, re-costing when JSON
 * escaping made the encoded form larger than the budget assumed.
 *
 * The reservation prices the pointer at the WORST-CASE omission (the whole
 * target, every line number at the total), whose digit counts bound the real
 * ones — so the reserved size is a safe upper bound and the final pointer is
 * never longer than what was reserved. The proof loop then covers the one thing
 * the reservation cannot know: how many bytes JSON escaping adds to this text.
 */
function fitReplacement(input: {
  readonly value: unknown;
  readonly path: readonly (string | number)[] | null;
  readonly target: string;
  readonly ref: SpillRef | undefined;
  readonly maxInlineBytes: number;
}): { readonly replaced: unknown } | undefined {
  const targetBytes = utf8ByteLength(input.target);
  const total = lineCount(input.target);
  const worst = { from: total, to: total, total };
  const reserve = utf8ByteLength(spillNotice(targetBytes, worst, input.ref?.locator)) + 2;
  const stub = input.path === null ? '""' : serialize(replaceAtPath(input.value, input.path, ''));
  if (stub === undefined) return undefined;
  let budget = input.maxInlineBytes - utf8ByteLength(stub) - reserve;
  for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
    if (budget < 0) return undefined;
    const preview = headTailPreview(input.target, budget);
    const notice = spillNotice(
      preview.omittedBytes,
      omittedLines(input.target, preview),
      input.ref?.locator
    );
    const text = preview.text.length > 0 ? `${preview.text}\n\n${notice}` : notice;
    const candidate = input.path === null ? text : replaceAtPath(input.value, input.path, text);
    const encoded = serialize(candidate);
    if (encoded === undefined) return undefined;
    const overflow = utf8ByteLength(encoded) - input.maxInlineBytes;
    // The cap is the advertised contract: a replacement that does not fit is not
    // shipped. (Any replacement that DOES fit is smaller than the original,
    // which is over the cap by the entry condition, so this one check subsumes
    // "never larger than what it replaced".)
    if (overflow <= 0) return { replaced: candidate };
    budget -= overflow;
  }
  return undefined;
}

interface StringLeaf {
  readonly path: readonly (string | number)[];
  readonly text: string;
}

/**
 * The longest string anywhere in the value, with the path to reach it. A result
 * that IS a string reports the empty path, so the spill file holds the raw text
 * rather than its JSON-quoted form.
 */
function largestStringLeaf(value: unknown): StringLeaf | null {
  let best: StringLeaf | null = null;
  let visited = 0;
  const stack: Array<{ node: unknown; path: readonly (string | number)[]; depth: number }> = [
    { node: value, path: [], depth: 0 },
  ];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    visited += 1;
    if (visited > MAX_WALK_NODES) break;
    const { node, path, depth } = entry;
    if (typeof node === 'string') {
      if (best === null || node.length > best.text.length) best = { path, text: node };
      continue;
    }
    if (depth >= MAX_WALK_DEPTH || node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        stack.push({ node: node[index], path: [...path, index], depth: depth + 1 });
      }
      continue;
    }
    for (const [key, child] of Object.entries(node)) {
      stack.push({ node: child, path: [...path, key], depth: depth + 1 });
    }
  }
  return best;
}

/** Immutably replace the string at `path`; every container along the way is copied. */
function replaceAtPath(
  value: unknown,
  path: readonly (string | number)[],
  replacement: string
): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return replacement;
  if (typeof head === 'number' && Array.isArray(value)) {
    return value.map((item, index) =>
      index === head ? replaceAtPath(item, rest, replacement) : item
    );
  }
  if (typeof head === 'string' && value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return { ...record, [head]: replaceAtPath(record[head], rest, replacement) };
  }
  return value;
}

/** `JSON.stringify`, with every "this is not a serializable payload" answer collapsed to `undefined`. */
function serialize(value: unknown): string | undefined {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Drop a partial UTF-8 sequence left at the END of a cut (donor's boundary trim). */
function trimTrailingPartialUtf8(bytes: Uint8Array): Uint8Array {
  for (let back = 1; back <= 3 && back <= bytes.byteLength; back += 1) {
    const index = bytes.byteLength - back;
    const lead = bytes[index] as number;
    if ((lead & 0b1100_0000) === 0b1000_0000) continue;
    const expected = sequenceLength(lead);
    return expected > back ? bytes.subarray(0, index) : bytes;
  }
  return bytes;
}

/** Drop continuation bytes left at the START of a cut (donor's boundary trim). */
function trimLeadingContinuationUtf8(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.byteLength && ((bytes[start] as number) & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return bytes.subarray(start);
}

function sequenceLength(lead: number): number {
  if ((lead & 0b1000_0000) === 0) return 1;
  if ((lead & 0b1110_0000) === 0b1100_0000) return 2;
  if ((lead & 0b1111_0000) === 0b1110_0000) return 3;
  if ((lead & 0b1111_1000) === 0b1111_0000) return 4;
  return 1;
}
