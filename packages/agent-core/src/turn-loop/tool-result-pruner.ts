// Provenance: adapted from deepseek-harness@47f943859b
// `packages/compaction/compaction-tool-result-pruner/src/config.ts:7-14` (the
// three budgets and the fixed marker) and `src/index.ts:83-122` (the
// head/marker/tail rewrite with its code-point slicing and its two post
// conditions). MIT, Copyright (c) 2026 DeepSeek — see
// docs/dev/THIRD_PARTY_PROVENANCE.md.
//
// STEP (a) OF THE DSH COMPACTION ORDER (plan §3.2-6): the model-free pass.
//
// WHY IT COMES FIRST AND WHY IT IS MODEL-FREE. A coding agent's context is
// mostly tool output, and tool output is mostly middle: the first screen says
// what the thing is and the last screen says how it ended. Cutting the middle
// out of over-budget results is deterministic, replay-safe, costs nothing, and
// on a long transcript it is usually the whole remedy — which is the point of
// the skip gate above it (donor `compaction-basic/src/index.ts:306-312`): prune,
// RE-MEASURE, and skip the summarization LLM entirely when the surface now fits.
// A compaction design that reaches for a model first pays for what arithmetic
// would have done.
//
// WHAT IT DELIBERATELY DOES NOT TOUCH. Only `text` is measured and only `text`
// is cut, exactly as the donor does: a JSON tool result is a structure the model
// parses, and half a JSON document is not a smaller result, it is a broken one.
// A large JSON output is therefore left alone here and falls through to the
// summary pass. Message identity, ordering, count and every `toolCallId` are
// preserved by construction, so the pruner can never break the tool-call/result
// pairing `assembleStepContext` validates.

import type { ModelMessage } from 'ai';

/** The fixed marker substituted for every removed middle span (donor `PRUNE_MARKER`). */
export const TOOL_RESULT_PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';

/**
 * The donor's budgets, in Unicode code points: prune a result over 8192, keeping
 * 4096 from the head and 1024 from the tail. Head-heavy because a tool result's
 * opening is its identity (the path, the command, the first error) while its
 * tail is only how it ended.
 */
export const TOOL_RESULT_PRUNE_DEFAULTS = {
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
} as const;

export interface ToolResultPruneConfig {
  readonly thresholdChars?: number;
  readonly headChars?: number;
  readonly tailChars?: number;
}

export interface ResolvedToolResultPruneConfig {
  readonly thresholdChars: number;
  readonly headChars: number;
  readonly tailChars: number;
}

export interface ToolResultPruneResult {
  readonly messages: readonly ModelMessage[];
  /** How many tool-result parts were rewritten. Zero means nothing was over budget. */
  readonly prunedCount: number;
  /** Unicode code points removed across every rewritten part. */
  readonly charsRemoved: number;
}

/** Count Unicode code points, so a cut can never split a surrogate pair. */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * Resolve and validate the budgets.
 *
 * The emitted head + marker + tail must fit INSIDE the threshold, or pruning a
 * result could make it larger than the bound it was pruned for — the donor's
 * invariant, kept because it is the only thing that makes the post-condition
 * below provable rather than hopeful.
 */
export function resolveToolResultPruneConfig(
  config: ToolResultPruneConfig = {}
): ResolvedToolResultPruneConfig {
  const resolved: ResolvedToolResultPruneConfig = {
    thresholdChars: config.thresholdChars ?? TOOL_RESULT_PRUNE_DEFAULTS.thresholdChars,
    headChars: config.headChars ?? TOOL_RESULT_PRUNE_DEFAULTS.headChars,
    tailChars: config.tailChars ?? TOOL_RESULT_PRUNE_DEFAULTS.tailChars,
  };
  assertPositiveInteger('thresholdChars', resolved.thresholdChars);
  assertNonNegativeInteger('headChars', resolved.headChars);
  assertNonNegativeInteger('tailChars', resolved.tailChars);
  const emitted =
    resolved.headChars + codePointLength(TOOL_RESULT_PRUNE_MARKER) + resolved.tailChars;
  if (emitted > resolved.thresholdChars) {
    throw new RangeError(
      `tool-result prune: headChars + marker + tailChars (${emitted}) must be at most thresholdChars (${resolved.thresholdChars})`
    );
  }
  return resolved;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`tool-result prune: ${name} (${value}) must be a positive integer`);
  }
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`tool-result prune: ${name} (${value}) must be a non-negative integer`);
  }
}

/** One addressable text slot inside a tool-result part, as this module rewrites it. */
type TextSlot = { readonly read: () => string; readonly write: (text: string) => void };

/**
 * Prune every over-budget tool result in a message list.
 *
 * IMMUTABLE: the input is never touched. A message with nothing over budget is
 * returned by reference (so `assembleStepContext`'s subsequence check still sees
 * identity), and only a message that actually changed is rebuilt.
 */
export function pruneToolResults(
  messages: readonly ModelMessage[],
  config: ToolResultPruneConfig = {}
): ToolResultPruneResult {
  const budgets = resolveToolResultPruneConfig(config);
  let prunedCount = 0;
  let charsRemoved = 0;
  const next = messages.map((message) => {
    const parts = contentParts(message);
    if (parts === null) return message;
    let changed = false;
    const nextParts = parts.map((part) => {
      if (!isToolResultPart(part)) return part;
      const rewritten = pruneToolResultPart(part, budgets);
      if (rewritten === null) return part;
      changed = true;
      prunedCount += 1;
      charsRemoved += rewritten.charsRemoved;
      return rewritten.part;
    });
    return changed ? ({ ...(message as object), content: nextParts } as ModelMessage) : message;
  });
  return { messages: prunedCount === 0 ? messages : next, prunedCount, charsRemoved };
}

function contentParts(message: unknown): readonly unknown[] | null {
  if (message === null || typeof message !== 'object') return null;
  const content = (message as { readonly content?: unknown }).content;
  return Array.isArray(content) ? content : null;
}

function isToolResultPart(part: unknown): part is Record<string, unknown> {
  if (part === null || typeof part !== 'object') return false;
  return (part as { readonly type?: unknown }).type === 'tool-result';
}

/**
 * The text slots of one tool-result part, in emission order, together with a
 * builder for the rewritten part.
 *
 * The AI SDK spells a tool result's payload three ways and this module handles
 * the two that carry model-visible prose: `{type:'text'|'error-text', value}`,
 * and `{type:'content', value:[…]}` whose text blocks are the donor's own shape.
 * `json`/`error-json` deliberately fall through untouched (see the header).
 */
function toolResultTextSlots(part: Record<string, unknown>): {
  readonly slots: readonly TextSlot[];
  readonly build: () => Record<string, unknown>;
} | null {
  const output = part.output;
  if (output === null || typeof output !== 'object') return null;
  const record = output as Record<string, unknown>;
  if (
    (record.type === 'text' || record.type === 'error-text') &&
    typeof record.value === 'string'
  ) {
    let value = record.value;
    return {
      slots: [
        {
          read: () => value,
          write: (text) => {
            value = text;
          },
        },
      ],
      build: () => ({ ...part, output: { ...record, value } }),
    };
  }
  if (record.type === 'content' && Array.isArray(record.value)) {
    const blocks = record.value.map((block) =>
      block !== null && typeof block === 'object' ? { ...(block as object) } : block
    ) as unknown[];
    const slots: TextSlot[] = [];
    for (const [index, block] of blocks.entries()) {
      if (block === null || typeof block !== 'object') continue;
      const typed = block as Record<string, unknown>;
      if (typed.type !== 'text' || typeof typed.text !== 'string') continue;
      slots.push({
        read: () => String((blocks[index] as Record<string, unknown>).text),
        write: (text) => {
          blocks[index] = { ...(blocks[index] as object), text };
        },
      });
    }
    return { slots, build: () => ({ ...part, output: { ...record, value: blocks } }) };
  }
  return null;
}

/**
 * The donor's head/marker/tail rewrite (`compaction-tool-result-pruner`
 * `src/index.ts:83-122`), applied across a part's text slots as one continuous
 * span so a result split over several text blocks is cut once, not once per
 * block.
 *
 * Returns `null` when the part is within budget — the caller then keeps the
 * original part by reference.
 */
function pruneToolResultPart(
  part: Record<string, unknown>,
  budgets: ResolvedToolResultPruneConfig
): { readonly part: Record<string, unknown>; readonly charsRemoved: number } | null {
  const addressed = toolResultTextSlots(part);
  if (addressed === null || addressed.slots.length === 0) return null;
  const totalChars = addressed.slots.reduce((sum, slot) => sum + codePointLength(slot.read()), 0);
  if (totalChars <= budgets.thresholdChars) return null;

  const removedStart = budgets.headChars;
  const removedEnd = totalChars - budgets.tailChars;
  let consumed = 0;
  let markerInserted = false;
  for (const slot of addressed.slots) {
    const points = Array.from(slot.read());
    const blockStart = consumed;
    const blockEnd = blockStart + points.length;
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart));
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart));
    const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart;
    const marker = intersectsRemoved && !markerInserted ? TOOL_RESULT_PRUNE_MARKER : '';
    if (marker.length > 0) markerInserted = true;
    slot.write(points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join(''));
    consumed = blockEnd;
  }
  if (!markerInserted) {
    throw new Error('tool-result prune: failed to locate the removed text span');
  }
  const charsAfter = addressed.slots.reduce((sum, slot) => sum + codePointLength(slot.read()), 0);
  // The donor's two post-conditions, kept verbatim in intent: the rewrite must
  // be strictly smaller AND within the threshold it was performed for. Config
  // validation makes both provable; asserting them is what keeps a future budget
  // edit from silently producing a "prune" that grows the context.
  if (charsAfter > budgets.thresholdChars || charsAfter >= totalChars) {
    throw new Error('tool-result prune: replacement must be smaller and within threshold');
  }
  return { part: addressed.build(), charsRemoved: totalChars - charsAfter };
}
