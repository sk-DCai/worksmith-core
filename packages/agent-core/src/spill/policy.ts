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
 * 1. A result whose model-visible serialization exceeds the cap is written in
 *    full to a spill file and replaced inline by a head+tail preview plus a
 *    locator notice.
 * 2. The notice's bytes are RESERVED INSIDE the cap — priced at the worst-case
 *    omission count so the reservation is always an upper bound. A naive preview
 *    that spent the whole budget and then appended the notice would exceed the
 *    documented cap, and for a marginally-oversized result could come out LARGER
 *    than the original.
 * 3. `read`-family tools are exempt, so a spill can never trigger a
 *    read → spill → read-again loop.
 * 4. BEST EFFORT, absolutely: no store, an unserializable value, a storage
 *    failure, or no within-cap replacement all leave the original result inline.
 *    A spill failure must never turn a successful tool call into a failed one.
 *
 * Where we diverge from the donor: their results are plain-text content blocks,
 * ours are structured JSON. So the policy first looks for the ONE oversized
 * string inside the result and bounds that in place, keeping `ok`, `path`,
 * `error` and the rest of the shape the model (and our artifact/receipt paths)
 * read. Only when no single string dominates does the whole result collapse to
 * the bounded text envelope.
 */

import { createLocalSpillStore, type SpillRef, type SpillStore } from './local-store.js';

/**
 * Model-facing cap for one tool result, in UTF-8 bytes (plan §3.2-8; the donor's
 * deployed `maxInlineBytes`). Roughly a long file — well past any output a
 * person reads in a transcript, and far below the point where one tool call
 * dominates a turn's context budget.
 */
export const SPILL_MAX_INLINE_BYTES = 50_000;

/** Depth and node ceilings for the value walk — a tool result is data, never trusted shape. */
const MAX_WALK_DEPTH = 8;
const MAX_WALK_NODES = 5_000;

/** How many times the replacement is re-costed before the policy gives up and keeps the original. */
const MAX_FIT_ATTEMPTS = 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The transform applied to one tool result; `wrapToolsWithToolFinishCallback` consumes it. */
export type ToolResultSpill = (toolName: string, result: unknown) => Promise<unknown>;

export interface SpillLogger {
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface CreateToolResultSpillOptions {
  /** Scopes the spill directory. The run id in production. */
  readonly scopeId: string;
  /** Storage backend; defaults to the private local store. */
  readonly store?: SpillStore;
  /** Inline cap in UTF-8 bytes; defaults to {@link SPILL_MAX_INLINE_BYTES}. */
  readonly maxInlineBytes?: number;
  readonly logger?: SpillLogger;
}

/**
 * `read`-family tools are exempt (donor :29-32). A spilled result names a file;
 * if the tool that reads files were itself spillable, a large read would spill,
 * the model would be told to read the spill file, and that read would spill
 * again. Matched on the last dotted segment so `fs.read` and a future
 * `docs.read` are both covered without matching `fs.read_only_something`.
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
  if (bytes.byteLength <= budget) return { text, omittedBytes: 0 };
  const head = trimTrailingPartialUtf8(bytes.subarray(0, Math.ceil(budget / 2)));
  const tailStart = bytes.byteLength - Math.floor(budget / 2);
  const tail = trimLeadingContinuationUtf8(bytes.subarray(tailStart));
  return {
    text: decoder.decode(head) + decoder.decode(tail),
    omittedBytes: bytes.byteLength - head.byteLength - tail.byteLength,
  };
}

/** The one-line notice appended to a preview. App-authored; never provider text. */
export function spillNotice(omittedBytes: number, locator: string): string {
  return `(Omitted ${omittedBytes} bytes. The full result was saved to ${locator}.)`;
}

/**
 * Build the tool-result transform. Returns a function that leaves every
 * within-cap and every exempt result exactly as it was.
 */
export function createToolResultSpill(options: CreateToolResultSpillOptions): ToolResultSpill {
  const maxInlineBytes = options.maxInlineBytes ?? SPILL_MAX_INLINE_BYTES;
  const store = options.store ?? createLocalSpillStore();
  return async (toolName, result) => {
    if (!Number.isInteger(maxInlineBytes) || maxInlineBytes <= 0) return result;
    if (isSpillExemptTool(toolName)) return result;
    try {
      const spilled = await spillOversizedResult({
        value: result,
        toolName,
        scopeId: options.scopeId,
        store,
        maxInlineBytes,
      });
      return spilled === undefined ? result : spilled.replaced;
    } catch (cause) {
      // Best effort, without exception: storage failure, permissions, ENOSPC, a
      // value that will not serialize — every one of them keeps the original.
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
  readonly toolName: string;
  readonly scopeId: string;
  readonly store: SpillStore;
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

  const ref = await input.store.saveText({
    scopeId: input.scopeId,
    suggestedName: `${input.toolName}.txt`,
    text: target,
  });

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
 * Compose preview + notice within the cap and prove it, re-costing when JSON
 * escaping made the encoded form larger than the budget assumed.
 *
 * The reservation prices the notice at the WORST-CASE omission count (the whole
 * target), whose digit count bounds the real count's — so the reserved size is a
 * safe upper bound and the final notice is never longer than what was reserved
 * (donor :163-174). The proof loop then covers the one thing the reservation
 * cannot know: how many bytes JSON escaping adds to this particular text.
 */
function fitReplacement(input: {
  readonly value: unknown;
  readonly path: readonly (string | number)[] | null;
  readonly target: string;
  readonly ref: SpillRef;
  readonly maxInlineBytes: number;
}): { readonly replaced: unknown } | undefined {
  const targetBytes = utf8ByteLength(input.target);
  const reserve = utf8ByteLength(spillNotice(targetBytes, input.ref.locator)) + 2;
  const stub = input.path === null ? '""' : serialize(replaceAtPath(input.value, input.path, ''));
  if (stub === undefined) return undefined;
  let budget = input.maxInlineBytes - utf8ByteLength(stub) - reserve;
  for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
    if (budget < 0) return undefined;
    const preview = headTailPreview(input.target, budget);
    const notice = spillNotice(preview.omittedBytes, input.ref.locator);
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
