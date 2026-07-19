import type { ModelMessage } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { escapeDelimiterTags } from '../shared/untrusted-text.js';
import { prepareStepMessages } from './prepare-task-step.js';

const DEFAULT_CONTEXT_LIMIT_TOKENS = 100_000;
const DEFAULT_TRIGGER_RATIO = 0.8;
const DEFAULT_RECENT_MESSAGES = 10;
const SUMMARY_OPEN = '<UNTRUSTED_HISTORY_SUMMARY>';
const SUMMARY_CLOSE = '</UNTRUSTED_HISTORY_SUMMARY>';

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

function estimateTokens(messages: ReadonlyArray<unknown>): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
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
      if (estimateTokens(messages) < trigger) return messages;
      return prepareStepMessages(messages as readonly ModelMessage[], {
        maxMessages: Math.max(recent, 2),
        headMessages: 0,
        tailMessages: Math.max(recent, 2),
        toolRetentionMessages: Math.max(recent, 2),
      });
    },
  };
}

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
        ...toModelMessages(summary.retainedMessages),
      ],
      droppedMessageCount: summary.offloadedMessageCount,
      droppedByteCount: summary.offloadedByteCount,
      historyOffloaded: true,
    };
  }

  if (hooks?.offloadHistory) {
    const offload = await hooks.offloadHistory(messages);
    validateOffloadResult(messages, offload);
    return {
      messages: toModelMessages(offload.retainedMessages),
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

function untrustedSummaryMessage(summary: string): ModelMessage {
  const escaped = escapeDelimiterTags(summary, ['UNTRUSTED_HISTORY_SUMMARY']);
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

function validateToolPairing(
  originalMessages: ReadonlyArray<unknown>,
  retainedMessages: ReadonlyArray<unknown>
): void {
  const originalPairs = toolPartIds(originalMessages);
  const retainedPairs = toolPartIds(retainedMessages);
  for (const id of new Set([...originalPairs.calls, ...originalPairs.results])) {
    const retainedCall = retainedPairs.calls.has(id);
    const retainedResult = retainedPairs.results.has(id);
    if (retainedCall !== retainedResult) {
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
