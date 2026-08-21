// Compaction, wired (plan §3.2-6), in the DSH order and no other:
//
//   (a) the model-free tool-result pruner   → `tool-result-pruner.ts`
//   (b) a monotonic `replaceGeneration`     → `CompactionSurface` below
//   (c) the durable summary transaction     → `createTurnCompactionHooks` below
//
// Provenance: the ORDER, the skip gate, the head-ward tool-pairing-balanced cut
// and the strict shrink guard are adapted from deepseek-harness@47f943859b —
// `packages/compaction/compaction-basic/src/index.ts:296-312` (prune →
// re-measure → skip the LLM), `src/region.ts:98-134` (cut selection with the
// balance loop at :122-127) and `:373-378` (the shrink guard);
// `packages/core/session/src/surface.ts:136-142, :362-379` supplies the
// generation counter. MIT, Copyright (c) 2026 DeepSeek — see
// docs/dev/THIRD_PARTY_PROVENANCE.md.
//
// THE TRIGGER IS TOKENS, NOT MESSAGES (build-decisions §13, corrected
// 2026-08-20). The live path measured LENGTH — "more than 18 messages" — which
// is a proxy for context pressure that is wrong in both directions at once: 40
// one-line exchanges triggered a cut that saved nothing, and three messages
// carrying a 200 KB file did not trigger at all, which is the case that actually
// overflows.
//
// SUMMARIES ARE NOT TRANSCRIPT ROWS (RFC C-37). The human transcript keeps
// everything; only the model surface shrinks. A summary written into
// `transcript_messages` would be a second history inside the one W1 exists to
// consolidate — so it goes through {@link TranscriptSummaryPort} into
// `transcript_summaries` and nowhere else.

import type { ModelMessage, ToolSet } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import type {
  TranscriptSummaryKey,
  TranscriptSummaryPort,
} from '../projection/transcript-summary-port.js';
import { type CapabilityEpoch, capabilityEpochMatches } from './capability-epoch.js';
import {
  buildSummarizationRequest,
  type HistorySummarizerPort,
  SUMMARY_ALGORITHM_VERSION,
} from './history-summarizer.js';
import { safeLogContext } from './safe-errors.js';
import { estimateMessageTokens } from './token-estimate.js';
import { pruneToolResults, type ToolResultPruneConfig } from './tool-result-pruner.js';
import type { Logger } from './types.js';

/** The model surface's context budget, in estimated tokens, when nothing says otherwise. */
export const DEFAULT_CONTEXT_LIMIT_TOKENS = 100_000;
/** Compaction engages at this fraction of the budget. */
export const DEFAULT_TRIGGER_RATIO = 0.8;
/** How much of the newest surface stays VERBATIM, in estimated tokens. */
export const DEFAULT_RETAIN_TOKENS = 8_000;

function messageByteCount(message: unknown): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

/**
 * (b) THE ONLY RETRY-AUTHORIZATION SIGNAL ON OVERFLOW.
 *
 * A monotonic count of committed replacements of the model surface. The overflow
 * arm retries a context-window failure IF AND ONLY IF this moved — that is, iff
 * the context actually got smaller. Without it, "the request did not fit" leads
 * to "retry the same request", which is an unbounded billed loop against a
 * provider that will refuse it identically every time; with it, a compaction
 * that changed nothing cannot authorize a retry, and the run fails visibly
 * instead of spinning.
 */
export interface CompactionSurface {
  /** Monotonic. Never decreases, never resets inside a run. */
  readonly replaceGeneration: number;
}

interface MutableCompactionSurface extends CompactionSurface {
  replaceGeneration: number;
}

export interface TurnCompactionOptions {
  readonly contextLimitTokens?: number;
  readonly triggerRatio?: number;
  readonly retainTokens?: number;
  readonly pruner?: ToolResultPruneConfig;
}

export interface TurnCompactionInput {
  readonly logger: Logger;
  /** The conversation's own system prompt — replayed for prefix-cache reuse. */
  readonly instructions: string;
  /** The conversation's own tools — replayed for the same reason. */
  readonly tools: ToolSet;
  readonly modelId: string;
  /** `(source, model)` and the agent/task the adapter derives the conversation from. */
  readonly summaryKey: TranscriptSummaryKey;
  readonly summaries?: TranscriptSummaryPort;
  readonly summarizer?: HistorySummarizerPort;
  /** C-38: what this turn's capability surface is, and what a summary must match. */
  readonly epoch: CapabilityEpoch;
  readonly abortSignal?: AbortSignal;
  readonly options?: TurnCompactionOptions;
}

export interface TurnCompaction {
  readonly hooks: AssembleContextHooks;
  readonly surface: CompactionSurface;
  /**
   * Hooks for a provider-confirmed context overflow: the threshold is bypassed
   * (the provider has already said the request does not fit) and the retained
   * tail is dropped to the floor, so the pass can force one useful reduction.
   */
  readonly overflowHooks: AssembleContextHooks;
}

/**
 * Build one turn's compaction hooks.
 *
 * Deliberately NOT a process-wide singleton: the summary key, the epoch, the
 * system prompt and the tools are all per turn, and a hook that captured them
 * once would summarize the third conversation under the first one's capability
 * surface — which is precisely the poisoned cache C-38 refuses.
 */
export function createTurnCompactionHooks(input: TurnCompactionInput): TurnCompaction {
  const surface: MutableCompactionSurface = { replaceGeneration: 0 };
  return {
    surface,
    hooks: buildHooks(input, surface, false),
    overflowHooks: buildHooks(input, surface, true),
  };
}

function buildHooks(
  input: TurnCompactionInput,
  surface: MutableCompactionSurface,
  overflow: boolean
): AssembleContextHooks {
  const limit = input.options?.contextLimitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS;
  const ratio = input.options?.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  const trigger = Math.floor(limit * ratio);
  const retainTokens = overflow ? 0 : (input.options?.retainTokens ?? DEFAULT_RETAIN_TOKENS);
  return {
    // (a) The model-free pass, FIRST. `compactMessages` is deliberately not
    // supplied: `assembleStepContext` runs it BEFORE this one, and a structural
    // cut ahead of the prune would drop whole messages to save bytes the prune
    // was about to remove for free.
    truncateToolArgs(messages) {
      const pruned = pruneToolResults(messages as readonly ModelMessage[], input.options?.pruner);
      if (pruned.prunedCount > 0) surface.replaceGeneration += 1;
      return pruned.messages;
    },
    async summarizeHistory(messages) {
      const surfaceMessages = messages as readonly ModelMessage[];
      const unchanged = {
        summary: '',
        retainedMessages: messages,
        offloadedPath: '',
        offloadedMessageCount: 0,
        offloadedByteCount: 0,
      };
      // THE SKIP GATE (donor `compaction-basic/src/index.ts:306-312`). The
      // prune has already landed and this is the RE-MEASURE: when the surface
      // now fits, the LLM is never called at all. On a 10K-message transcript
      // whose tool output was the whole problem, this is the entire compaction.
      if (!overflow && estimateMessageTokens(surfaceMessages) < trigger) return unchanged;

      const keepFrom = selectCompactionCut(surfaceMessages, retainTokens);
      if (keepFrom === null) return unchanged;
      const region = surfaceMessages.slice(0, keepFrom);
      const retained = surfaceMessages.slice(keepFrom);

      const summary = await resolveSummary({ input, region, retained });
      if (summary === null) return unchanged;

      // (c) THE STRICT SHRINK GUARD (donor `region.ts:373-378`). A summary that
      // is not smaller than what it replaces has bought nothing and cost a
      // dispatch; committing it would also let the overflow arm read a moved
      // generation and retry a request that did not actually shrink.
      const summaryTokens = estimateMessageTokens([summaryMessage(summary.text)]);
      const regionTokens = estimateMessageTokens(region);
      if (summaryTokens >= regionTokens) {
        input.logger.warn('compaction summary was not smaller than the region it replaces', {
          ...safeLogContext('compaction_summary_not_smaller'),
        });
        return unchanged;
      }

      if (summary.fresh) await persistSummary({ input, retained, text: summary.text });
      surface.replaceGeneration += 1;
      return {
        summary: summary.text,
        retainedMessages: retained,
        offloadedPath: '',
        offloadedMessageCount: region.length,
        offloadedByteCount: region.reduce((total, message) => total + messageByteCount(message), 0),
      };
    },
  };
}

/** The shape the shrink guard prices — what `assembleStepContext` will actually emit. */
function summaryMessage(text: string): ModelMessage {
  return { role: 'user', content: text };
}

/**
 * The cached summary, or a fresh one, or `null` when neither is available.
 *
 * READ FIRST, and refuse hard (C-38). A stored summary is served only when its
 * epoch, its epoch algorithm and its summary algorithm all match this turn's,
 * and only while everything it does NOT cover is still verbatim in the retained
 * tail. Every other outcome resummarizes — a stale-capability summary is a
 * poisoned cache, not a cheap one.
 */
async function resolveSummary(context: {
  readonly input: TurnCompactionInput;
  readonly region: readonly ModelMessage[];
  readonly retained: readonly ModelMessage[];
}): Promise<{ readonly text: string; readonly fresh: boolean } | null> {
  const { input, region, retained } = context;
  const cached = await readCachedSummary(input, retained.length);
  if (cached !== null) return { text: cached, fresh: false };
  if (input.summarizer === undefined) return null;
  try {
    const text = await input.summarizer.summarize(
      buildSummarizationRequest({
        instructions: input.instructions,
        tools: input.tools,
        regionMessages: region,
        modelId: input.modelId,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      })
    );
    return text.trim().length === 0 ? null : { text, fresh: true };
  } catch {
    // A failed auxiliary dispatch never fails the turn: the model-free prune
    // has already landed and is durable, and the turn proceeds on it.
    input.logger.warn('history summarization failed; continuing without a summary', {
      ...safeLogContext('compaction_summarize_failed'),
    });
    return null;
  }
}

async function readCachedSummary(
  input: TurnCompactionInput,
  retainedMessageCount: number
): Promise<string | null> {
  if (input.summaries === undefined) return null;
  const read = await input.summaries.read(input.summaryKey);
  if (!read.ok) {
    input.logger.warn('transcriptSummaries.read returned err', {
      ...safeLogContext('compaction_summary_read_failed'),
    });
    return null;
  }
  const record = read.value;
  if (record === null) return null;
  if (record.algorithmVersion !== SUMMARY_ALGORITHM_VERSION) return null;
  if (!capabilityEpochMatches(input.epoch, record)) return null;
  if (record.messagesAfterCoverage > retainedMessageCount) return null;
  return record.text.trim().length === 0 ? null : record.text;
}

async function persistSummary(context: {
  readonly input: TurnCompactionInput;
  readonly retained: readonly ModelMessage[];
  readonly text: string;
}): Promise<void> {
  const { input, retained } = context;
  if (input.summaries === undefined) return;
  try {
    const written = await input.summaries.write({
      ...input.summaryKey,
      text: context.text,
      algorithmVersion: SUMMARY_ALGORITHM_VERSION,
      epoch: input.epoch.epoch,
      epochAlgo: input.epoch.epochAlgo,
      retainedMessageCount: retained.length,
    });
    if (!written.ok) {
      input.logger.warn('transcriptSummaries.write returned err', {
        ...safeLogContext('compaction_summary_write_failed'),
      });
    }
  } catch {
    input.logger.warn('transcriptSummaries.write failed', {
      ...safeLogContext('compaction_summary_write_failed'),
    });
  }
}

/**
 * (c) THE HEAD-WARD, TOOL-PAIRING-BALANCED CUT (donor `region.ts:98-134`).
 *
 * Walk back from the newest message until the retained tail is worth
 * `retainTokens`, then keep walking back until the cut does not separate a tool
 * call from its result. Head-anchored because a conversation's oldest span is
 * the one a summary can stand in for; balanced because a surface whose call and
 * result are split is rejected outright by several providers and is meaningless
 * to the rest.
 *
 * Returns the index the retained tail starts at, or `null` when there is nothing
 * safe to compact.
 */
export function selectCompactionCut(
  messages: readonly ModelMessage[],
  retainTokens: number
): number | null {
  if (messages.length === 0) return null;
  let accumulated = 0;
  let keepFrom = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    accumulated += estimateMessageTokens([messages[index]]);
    keepFrom = index;
    if (accumulated >= retainTokens) break;
  }
  if (keepFrom === 0) return null;
  while (keepFrom > 0 && !cutBalancedBefore(messages, keepFrom)) keepFrom -= 1;
  return keepFrom === 0 ? null : keepFrom;
}

/**
 * Whether cutting immediately before `index` leaves no unanswered tool call
 * behind (donor `compaction/src/tool-pairing.ts:117-119`, folded inline: our
 * surface is a plain message array, so the donor's per-session balance cache has
 * nothing to cache).
 */
function cutBalancedBefore(messages: readonly ModelMessage[], index: number): boolean {
  let open = 0;
  for (const message of messages.slice(0, index)) {
    open += messageToolDelta(message);
    if (open < 0) return false;
  }
  return open === 0;
}

function messageToolDelta(message: unknown): number {
  if (message === null || typeof message !== 'object') return 0;
  const content = (message as { readonly content?: unknown }).content;
  if (!Array.isArray(content)) return 0;
  let delta = 0;
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const type = (part as { readonly type?: unknown }).type;
    if (type === 'tool-call') delta += 1;
    if (type === 'tool-result' || type === 'tool-error') delta -= 1;
  }
  return delta;
}
