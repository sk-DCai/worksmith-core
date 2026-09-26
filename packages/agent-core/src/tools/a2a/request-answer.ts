// What a `request_from_agent` call returns when its wait ends (L8-1).
//
// The asking run ended on the call; the run that carries on starts from its
// final checkpoint with the call's result replaced by one of these. A
// colleague's words are wrapped exactly as they are everywhere else a peer
// speaks (the untrusted notice, then the fenced text), so an answer can never
// read as the operator or the user talking.

import { A2A_LIMITS, REQUEST_FROM_AGENT_TOOL_NAME } from '@worksmith/protocol';
import { escapeDelimiterTags } from '../../shared/untrusted-text.js';
import {
  UNTRUSTED_AGENT_MESSAGE_CLOSE,
  UNTRUSTED_AGENT_MESSAGE_NOTICE,
  UNTRUSTED_AGENT_MESSAGE_OPEN,
  UNTRUSTED_AGENT_MESSAGE_TAG,
} from './thread-context.js';

/** How a wait ended, with what the result needs to say. */
export type RequestAnswer =
  /** The colleague answered: its reply run's closing words, or a message it sent back (Q3). */
  | { readonly kind: 'reply' | 'explicit'; readonly body: string }
  /** The colleague's run finished without a word. */
  | { readonly kind: 'empty' }
  /** The colleague's run failed or was stopped; `reason` is the app's notice. */
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'deadline' }
  | { readonly kind: 'person-spoke' };

/** The call's new result, as the continuation's checkpoint carries it. */
export type RequestAnswerResult =
  | {
      readonly answered: true;
      readonly from: string;
      readonly reply: string;
      /** Files handed over with the answer (L8-2); empty until that lands. */
      readonly artifacts: readonly never[];
    }
  | {
      readonly answered: false;
      readonly reason: 'no-reply' | 'failed' | 'deadline' | 'person-spoke';
      readonly note: string;
    };

export function requestAnswerResult(input: {
  readonly from: string;
  readonly answer: RequestAnswer;
}): RequestAnswerResult {
  const { from, answer } = input;
  switch (answer.kind) {
    case 'reply':
    case 'explicit':
      return {
        answered: true,
        from,
        reply: `${UNTRUSTED_AGENT_MESSAGE_NOTICE}\n${UNTRUSTED_AGENT_MESSAGE_OPEN}${escapeDelimiterTags(
          answer.body.slice(0, A2A_LIMITS.bodyCharacters),
          [UNTRUSTED_AGENT_MESSAGE_TAG]
        )}${UNTRUSTED_AGENT_MESSAGE_CLOSE}`,
        artifacts: [],
      };
    case 'empty':
      return {
        answered: false,
        reason: 'no-reply',
        note: `${from} finished without answering. Carry on without it.`,
      };
    case 'failed':
      return { answered: false, reason: 'failed', note: answer.reason };
    case 'deadline':
      return {
        answered: false,
        reason: 'deadline',
        note: `${from} has not answered yet, so this stopped waiting. Carry on without it; a later answer still lands in the thread you share.`,
      };
    case 'person-spoke':
      return {
        answered: false,
        reason: 'person-spoke',
        note: `The user wrote to you before ${from} answered, so this stopped waiting. Their message follows. A later answer still lands in the thread you share.`,
      };
  }
}

/** Whether a checkpointed tool result is THIS delivery's waiting ask. */
export function isWaitingRequestResult(
  part: { readonly toolName: string; readonly output: unknown },
  deliveryId: string
): boolean {
  if (part.toolName !== REQUEST_FROM_AGENT_TOOL_NAME) return false;
  const output = part.output as { readonly type?: unknown; readonly value?: unknown } | null;
  if (output?.type !== 'json' || output.value === null || typeof output.value !== 'object')
    return false;
  const value = output.value as { readonly waiting?: unknown; readonly deliveryId?: unknown };
  return value.waiting === true && value.deliveryId === deliveryId;
}
