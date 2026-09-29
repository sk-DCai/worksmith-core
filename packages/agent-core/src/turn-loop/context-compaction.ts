import type { ModelMessage } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { VOLATILE_CONTEXT_TAG } from '../prompts/volatile-context.js';
import { escapeDelimiterTags } from '../shared/untrusted-text.js';
import { withoutReasoning } from '../shared/without-reasoning.js';
import { prepareStepMessages } from './prepare-task-step.js';
import { estimateMessageTokens } from './token-estimate.js';
import { DEFAULT_CONTEXT_LIMIT_TOKENS, DEFAULT_TRIGGER_RATIO } from './turn-compaction.js';

const DEFAULT_RECENT_MESSAGES = 10;

import { SUMMARY_CLOSE, SUMMARY_OPEN } from './compaction-survival.js';

export interface CreateDefaultCompactionHooksOptions {
  readonly contextLimitTokens?: number;
  readonly triggerRatio?: number;
  readonly recentMessagesToKeep?: number;
}

export interface AssembleStepContextResult {
  readonly messages: readonly ModelMessage[];
  readonly droppedMessageCount: number;
  readonly droppedByteCount: number;
  readonly historyOffloaded: boolean;
}

interface HistoryOffloadResult {
  readonly retainedMessages: ReadonlyArray<unknown>;
  readonly offloadedMessageCount: number;
  readonly offloadedByteCount: number;
}

function messageByteCount(message: unknown): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

export function createDefaultCompactionHooks(
  options: CreateDefaultCompactionHooksOptions = {}
): AssembleContextHooks {
  const contextLimit = options.contextLimitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS;
  const ratio = options.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  const recent = options.recentMessagesToKeep ?? DEFAULT_RECENT_MESSAGES;
  const trigger = Math.floor(contextLimit * ratio);

  return {
    compactMessages(messages) {
      if (estimateMessageTokens(messages) < trigger) return messages;
      return prepareStepMessages(messages as readonly ModelMessage[], {
        maxMessages: Math.max(recent, 2),
        headMessages: 0,
        tailMessages: Math.max(recent, 2),
        toolRetentionMessages: Math.max(recent, 2),
        // Already past the token trigger, so the structural cut must not be
        // gated a second time by its own budget (plan §3.2-6: the trigger is
        // tokens; this hook has already answered that question).
        triggerTokens: 0,
      });
    },
  };
}

/**
 * The step's context after the hooks ran. When a hook offloaded history, the
 * retained messages lose their reasoning (HIST-1): each signed thinking block
 * was produced under the history now replaced, and may not be replayed under
 * the new one. The compacted surface is append-only again from here.
 */
export async function assembleStepContext(input: {
  readonly hooks?: AssembleContextHooks;
  readonly messages: readonly ModelMessage[];
}): Promise<AssembleStepContextResult> {
  const hooks = input.hooks;
  let messages = input.messages as ReadonlyArray<unknown>;
  if (hooks?.compactMessages) messages = hooks.compactMessages(messages, {});
  if (hooks?.truncateToolArgs) messages = hooks.truncateToolArgs(messages);

  if (hooks?.summarizeHistory) {
    const summary = await hooks.summarizeHistory(messages);
    validateOffloadResult(messages, summary);
    if (summary.offloadedMessageCount === 0) return unchanged(summary.retainedMessages);
    if (summary.summary.trim().length === 0) {
      throw new Error('history summary must not be empty when messages are offloaded');
    }
    return {
      messages: [
        untrustedSummaryMessage(summary.summary),
        ...withoutReasoning(toModelMessages(summary.retainedMessages)),
      ],
      droppedMessageCount: summary.offloadedMessageCount,
      droppedByteCount: summary.offloadedByteCount,
      historyOffloaded: true,
    };
  }

  if (hooks?.offloadHistory) {
    const offload = await hooks.offloadHistory(messages);
    validateOffloadResult(messages, offload);
    const retained = toModelMessages(offload.retainedMessages);
    return {
      messages: offload.offloadedMessageCount > 0 ? withoutReasoning(retained) : retained,
      droppedMessageCount: offload.offloadedMessageCount,
      droppedByteCount: offload.offloadedByteCount,
      historyOffloaded: offload.offloadedMessageCount > 0,
    };
  }

  return unchanged(messages);
}

function unchanged(messages: ReadonlyArray<unknown>): AssembleStepContextResult {
  return {
    messages: toModelMessages(messages),
    droppedMessageCount: 0,
    droppedByteCount: 0,
    historyOffloaded: false,
  };
}

export function untrustedSummaryMessage(summary: string): ModelMessage {
  // Model-written: it can neither close its own framing nor open a turn context.
  const escaped = escapeDelimiterTags(summary, ['UNTRUSTED_HISTORY_SUMMARY', VOLATILE_CONTEXT_TAG]);
  return {
    role: 'user',
    content: `${SUMMARY_OPEN}\n${escaped}\n${SUMMARY_CLOSE}`,
  };
}

function toModelMessages(messages: ReadonlyArray<unknown>): readonly ModelMessage[] {
  return messages as readonly ModelMessage[];
}

function validateOffloadResult(
  originalMessages: ReadonlyArray<unknown>,
  result: HistoryOffloadResult
): void {
  const offloaded = collectOffloadedMessages(originalMessages, result.retainedMessages);
  if (offloaded === null) {
    throw new Error('history hook retained messages must be an exact subsequence of its input');
  }
  if (result.offloadedMessageCount !== offloaded.length) {
    throw new Error('history hook offloaded message count does not match retained messages');
  }
  // Contract (context-hooks.ts): offloadedByteCount is the sum of each removed
  // message's standalone JSON serialization — not a whole-array serialization
  // delta, which would bake array commas/brackets into the expected value.
  const expectedByteCount = offloaded.reduce(
    (total: number, message) => total + messageByteCount(message),
    0
  );
  if (result.offloadedByteCount !== expectedByteCount) {
    throw new Error(
      'history hook offloaded byte count must equal the summed standalone-serialized bytes of the offloaded messages'
    );
  }
  validateToolPairing(originalMessages, result.retainedMessages);
}

/** Returns the messages removed by the hook, or null if `retainedMessages` is not an exact in-order subsequence. */
function collectOffloadedMessages(
  originalMessages: ReadonlyArray<unknown>,
  retainedMessages: ReadonlyArray<unknown>
): readonly unknown[] | null {
  const offloaded: unknown[] = [];
  let originalIndex = 0;
  for (const retained of retainedMessages) {
    let matched = false;
    while (originalIndex < originalMessages.length) {
      const candidate = originalMessages[originalIndex];
      originalIndex += 1;
      if (sameMessage(candidate, retained)) {
        matched = true;
        break;
      }
      offloaded.push(candidate);
    }
    if (!matched) return null;
  }
  offloaded.push(...originalMessages.slice(originalIndex));
  return offloaded;
}

function sameMessage(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The hook must not SPLIT a tool call from its result — which is a claim about
 * what the hook did, not about what the surface already was.
 *
 * ONLY IDS THAT WERE PAIRED IN THE INPUT ARE CHECKED. The earlier version walked
 * every id in the input and demanded the retained surface hold both halves or
 * neither, which quietly asserted that the INPUT was always fully paired. It is
 * not: a turn suspended on a tool approval carries a `tool-call` whose result
 * does not exist yet, and that is the surface the very next checkpoint is built
 * from. The assertion never fired only because `summarizeHistory` had no
 * production caller — the moment compaction supplied one, every approval
 * suspension failed context assembly and terminalized the turn
 * `model_stream_failed` (caught by the multi-call approval and approved-replay
 * suites the first time these hooks were wired).
 *
 * Nothing is weakened: the retained list is already required to be an in-order
 * SUBSEQUENCE, so a hook cannot invent a half. Dropping the head of a pair while
 * keeping its result — the actual corruption — is still a paired id and still
 * throws.
 */
function validateToolPairing(
  originalMessages: ReadonlyArray<unknown>,
  retainedMessages: ReadonlyArray<unknown>
): void {
  const originalPairs = toolPartIds(originalMessages);
  const retainedPairs = toolPartIds(retainedMessages);
  for (const id of originalPairs.calls) {
    if (!originalPairs.results.has(id)) continue;
    if (retainedPairs.calls.has(id) !== retainedPairs.results.has(id)) {
      throw new Error(`history hook broke tool-call/result pairing for ${id}`);
    }
  }
}

function toolPartIds(messages: ReadonlyArray<unknown>): {
  readonly calls: ReadonlySet<string>;
  readonly results: ReadonlySet<string>;
} {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    const content = (message as { readonly content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue;
      const value = part as { readonly type?: unknown; readonly toolCallId?: unknown };
      if (typeof value.toolCallId !== 'string') continue;
      if (value.type === 'tool-call') calls.add(value.toolCallId);
      if (value.type === 'tool-result') results.add(value.toolCallId);
    }
  }
  return { calls, results };
}
