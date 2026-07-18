import type { ModelMessage } from 'ai';

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import { prepareStepMessages } from './prepare-task-step.js';

const DEFAULT_CONTEXT_LIMIT_TOKENS = 100_000;
const DEFAULT_TRIGGER_RATIO = 0.8;
const DEFAULT_RECENT_MESSAGES = 10;

export interface CreateDefaultCompactionHooksOptions {
  readonly contextLimitTokens?: number;
  readonly triggerRatio?: number;
  readonly recentMessagesToKeep?: number;
}

function estimateTokens(messages: ReadonlyArray<unknown>): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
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
}): Promise<readonly ModelMessage[]> {
  const hooks = input.hooks;
  if (hooks === undefined || input.messages.length > 10_000) {
    return input.messages;
  }
  let messages = input.messages as ReadonlyArray<unknown>;
  if (hooks.compactMessages) messages = hooks.compactMessages(messages, {});
  if (hooks.truncateToolArgs) messages = hooks.truncateToolArgs(messages);
  return messages as readonly ModelMessage[];
}
