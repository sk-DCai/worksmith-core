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
import { boundSummaryText, summaryCeilingTokens } from './compaction-bounds.js';
import type { CompactionLogPort, CompactionTaskStatePort } from './compaction-ports.js';
import {
  type CompactionResidue,
  extractCompactionResidue,
  withCarriedReferences,
} from './compaction-survival.js';
import { type CompactionTaskScheduler, compactionTaskKey } from './compaction-task.js';
import {
  asHistorySummary,
  buildSummarizationRequest,
  type HistorySummarizerPort,
  type HistorySummary,
  SUMMARY_ALGORITHM_VERSION,
} from './history-summarizer.js';
import { safeLogContext } from './safe-errors.js';
import { estimateMessageTokens } from './token-estimate.js';
import { pruneToolResults, type ToolResultPruneConfig } from './tool-result-pruner.js';
import type { Logger, ProviderDescriptor } from './types.js';

/** The model surface's context budget, in estimated tokens, when nothing says otherwise. */
export const DEFAULT_CONTEXT_LIMIT_TOKENS = 100_000;
/** Compaction engages at this fraction of the window (L2-5: 75%, until the measured ceiling). */
export const DEFAULT_TRIGGER_RATIO = 0.75;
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

export interface MutableCompactionSurface extends CompactionSurface {
  replaceGeneration: number;
}

export interface TurnCompactionOptions {
  readonly contextLimitTokens?: number;
  readonly triggerRatio?: number;
  /**
   * The ABSOLUTE prompt size compaction engages at, overriding `triggerRatio`.
   *
   * A ratio cannot express "leave room for the model's own maximum generation",
   * which is what the measured budget actually needs to say (see
   * `compaction-budget.ts`): on a 200 000-token window with a 64 000-token
   * output ceiling, the honest trigger is 136 000, and no ratio of the window
   * names that number for every model at once.
   */
  readonly triggerTokens?: number;
  readonly retainTokens?: number;
  /**
   * The largest prompt the next request may carry: the window minus the model's
   * output headroom. Past it, a step that is no boundary compacts FORCED (L2-5).
   */
  readonly forcedLimitTokens?: number;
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
  /** The run whose turn triggered this compaction — what its dispatch bills to. */
  readonly runId: string;
  readonly summaries?: TranscriptSummaryPort;
  readonly summarizer?: HistorySummarizerPort;
  /** C-38: what this turn's capability surface is, and what a summary must match. */
  readonly epoch: CapabilityEpoch;
  readonly abortSignal?: AbortSignal;
  readonly options?: TurnCompactionOptions;
  /**
   * The provider this turn dispatches against, read at call time.
   *
   * A THUNK because the descriptor is resolved after these hooks are built —
   * `runAgentTurn` needs the hooks to build the very checkpoint the descriptor
   * lands on — and because a resumed turn's descriptor comes off the checkpoint
   * rather than off a fresh lookup. Production's summarizer needs it: an
   * auxiliary dispatch has to reach the same provider under the same
   * credentials as the conversation it is summarizing.
   */
  readonly provider?: () => ProviderDescriptor | undefined;
  /**
   * When present, summarization runs as a BACKGROUND TASK rather than inline
   * (see `compaction-task.ts`). Absent, compaction behaves as it always has:
   * the turn waits for its own summary.
   *
   * Explicit rather than defaulted because the two modes make different
   * promises about the SAME turn. With a scheduler, a turn that crosses the
   * threshold proceeds immediately on the model-free prune and the summary
   * lands for the turn after it; without one, this turn pays for the
   * summarization dispatch before it may answer. Production wants the first and
   * every summary-transaction test wants the second, so which one is in force
   * is a stated input rather than an ambient default.
   */
  readonly scheduler?: CompactionTaskScheduler;
  /** L2-5: the task's DATABASE state, for the structured part of a summary. */
  readonly taskState?: CompactionTaskStatePort;
  /** L2-5: where each compaction is recorded durably. */
  readonly compactionLog?: CompactionLogPort;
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
  const trigger = input.options?.triggerTokens ?? Math.floor(limit * ratio);
  const retainTokens = overflow ? 0 : (input.options?.retainTokens ?? DEFAULT_RETAIN_TOKENS);
  const ceiling = summaryCeilingTokens(limit);
  const taskKey = compactionTaskKey(input.summaryKey);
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

      // THE CARRIED-FORWARD TIER (compaction-survival.ts). Harvested from the
      // region BEFORE anything is asked of a model, because it must be true
      // whether the summarizer answers, refuses, or is not composed at all.
      const residue = extractCompactionResidue(region);

      const cached = await readCachedSummary(input, retained.length);
      if (cached !== null) {
        return commit({ text: cached, residue, region, retained, surface, input });
      }

      // BACKGROUND (L5b/L5d). The prune has already landed and is already
      // durable, so this turn has a smaller surface to proceed on and no reason
      // to wait for a dispatch. The summary lands for the turn after this one.
      // Not on the overflow arm: there, the provider has already refused the
      // request and "proceed on the prune" is not an option.
      if (!overflow && input.scheduler !== undefined) {
        input.scheduler.request({
          key: taskKey,
          work: async (signal) => {
            const produced = await produceSummary({
              input,
              region,
              retained,
              ceiling,
              residue,
              signal,
            });
            return produced?.stored ?? false;
          },
          ...(input.abortSignal ? { parentSignal: input.abortSignal } : {}),
        });
        return unchanged;
      }

      // The overflow arm joins a background task already in flight rather than
      // paying for a second dispatch of the same region against the same key.
      if (overflow && input.scheduler?.stateOf(taskKey) === 'running') {
        await input.scheduler.awaitSettled(taskKey);
        const afterTask = await readCachedSummary(input, retained.length);
        if (afterTask !== null) {
          return commit({ text: afterTask, residue, region, retained, surface, input });
        }
      }

      const produced = await produceSummary({
        input,
        region,
        retained,
        ceiling,
        residue,
        ...(input.abortSignal ? { signal: input.abortSignal } : {}),
      });
      if (produced === null) return unchanged;
      return commit({ text: produced.text, residue, region, retained, surface, input });
    },
  };
}

/**
 * Commit one compaction to the model surface, or refuse it.
 *
 * (c) THE STRICT SHRINK GUARD (donor `region.ts:373-378`). A summary that is not
 * smaller than what it replaces has bought nothing and cost a dispatch;
 * committing it would also let the overflow arm read a moved generation and
 * retry a request that did not actually shrink. It is priced on the FINAL text —
 * carried-forward references included — because that is what the surface will
 * actually carry.
 */
export function commit(context: {
  readonly text: string;
  readonly residue: CompactionResidue;
  readonly region: readonly ModelMessage[];
  readonly retained: readonly ModelMessage[];
  readonly surface: MutableCompactionSurface;
  readonly input: TurnCompactionInput;
}): {
  readonly summary: string;
  readonly retainedMessages: ReadonlyArray<unknown>;
  readonly offloadedPath: string;
  readonly offloadedMessageCount: number;
  readonly offloadedByteCount: number;
} {
  const { region, retained } = context;
  const text = withCarriedReferences(context.text, context.residue);
  const unchanged = {
    summary: '',
    retainedMessages: retained as ReadonlyArray<unknown>,
    offloadedPath: '',
    offloadedMessageCount: 0,
    offloadedByteCount: 0,
  };
  if (estimateMessageTokens([summaryMessage(text)]) >= estimateMessageTokens(region)) {
    context.input.logger.warn('compaction summary was not smaller than the region it replaces', {
      ...safeLogContext('compaction_summary_not_smaller'),
    });
    // The retained tail alone is NOT a legal answer here: `assembleStepContext`
    // validates that the hook's retained list is a subsequence of its input and
    // that the reported offload counts match, and a refusal that dropped the
    // region without a summary would be a silent history loss, not a refusal.
    return { ...unchanged, retainedMessages: [...region, ...retained] };
  }
  context.surface.replaceGeneration += 1;
  return {
    summary: text,
    retainedMessages: retained,
    offloadedPath: '',
    offloadedMessageCount: region.length,
    offloadedByteCount: region.reduce((total, message) => total + messageByteCount(message), 0),
  };
}

/**
 * Produce and durably record one summary. The unit of work a CompactTask runs.
 *
 * Returns the bounded text, or `null` when there is nothing to commit — no
 * summarizer composed, an empty answer, or a dispatch that threw. Every one of
 * those is a degraded turn, never a failed one: the model-free prune has already
 * landed and the turn proceeds on it.
 */
export async function produceSummary(context: {
  readonly input: TurnCompactionInput;
  readonly region: readonly ModelMessage[];
  readonly retained: readonly ModelMessage[];
  readonly ceiling: number;
  readonly residue: CompactionResidue;
  readonly signal?: AbortSignal;
}): Promise<
  (Omit<HistorySummary, 'text'> & { readonly text: string; readonly stored: boolean }) | null
> {
  const { input, region, retained, residue } = context;
  if (input.summarizer === undefined) return null;
  const provider = input.provider?.();
  let summary: HistorySummary;
  try {
    const answer = await input.summarizer.summarize(
      buildSummarizationRequest({
        instructions: input.instructions,
        tools: input.tools,
        regionMessages: region,
        modelId: input.modelId,
        agentId: input.summaryKey.agentId,
        runId: input.runId,
        ...(provider === undefined ? {} : { provider }),
        ...(context.signal ? { abortSignal: context.signal } : {}),
      })
    );
    summary = asHistorySummary(answer);
  } catch {
    // A failed auxiliary dispatch never fails the turn: the model-free prune
    // has already landed and is durable, and the turn proceeds on it.
    input.logger.warn('history summarization failed; continuing without a summary', {
      ...safeLogContext('compaction_summarize_failed'),
    });
    return null;
  }
  const text = summary.text;
  if (text.trim().length === 0) return null;
  // BOUNDED BEFORE IT IS STORED (compaction-bounds.ts). The ceiling has to bite
  // at the write, not at the read: a stored summary is what the NEXT compaction
  // folds into its region, so an unbounded row is the balloon itself.
  const bounded = boundSummaryText(text, context.ceiling);
  if (bounded.truncated) {
    input.logger.warn('compaction summary exceeded its ceiling and was truncated', {
      ...safeLogContext('compaction_summary_truncated'),
    });
  }
  // THE SHRINK GUARD RUNS BEFORE THE WRITE. A refused summary must leave no
  // durable row: a persisted one is re-served from cache on every later turn,
  // re-refused by `commit`, and the thread is stuck on prune-only compaction
  // while the Log claims a compaction that never committed. Priced exactly as
  // `commit` prices it — final text, carried references included.
  const finalText = withCarriedReferences(bounded.text, residue);
  if (estimateMessageTokens([summaryMessage(finalText)]) >= estimateMessageTokens(region)) {
    input.logger.warn('compaction summary was not smaller than the region; not persisted', {
      ...safeLogContext('compaction_summary_not_smaller'),
    });
    return null;
  }
  const stored = await persistSummary({ input, retained, text: bounded.text });
  return { ...summary, text: bounded.text, stored };
}

/** The shape the shrink guard prices — what `assembleStepContext` will actually emit. */
function summaryMessage(text: string): ModelMessage {
  return { role: 'user', content: text };
}

/**
 * The stored summary for this turn's key, or `null`.
 *
 * READ FIRST, and refuse hard (C-38). A stored summary is served only when its
 * epoch, its epoch algorithm and its summary algorithm all match this turn's,
 * and only while everything it does NOT cover is still verbatim in the retained
 * tail. Every other outcome resummarizes — a stale-capability summary is a
 * poisoned cache, not a cheap one.
 */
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
}): Promise<boolean> {
  const { input, retained } = context;
  if (input.summaries === undefined) return false;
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
      return false;
    }
    return written.value.stored;
  } catch {
    input.logger.warn('transcriptSummaries.write failed', {
      ...safeLogContext('compaction_summary_write_failed'),
    });
    return false;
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
