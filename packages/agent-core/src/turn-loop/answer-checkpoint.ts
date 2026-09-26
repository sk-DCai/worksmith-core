// L1-8b: the checkpoint an answered task question continues from.
//
// A task agent's `ask_user` ends its run: the run settles, the task waits for
// the person, and the question's tool result tells the model the answer "arrives
// as their next message". A delegated task's earlier runs are not replayed as
// history, so the answer cannot simply arrive as a new run's prompt. Instead the
// answer run starts from the asking run's FINAL checkpoint, with that tool
// result replaced by the person's answer: the model reads its own question
// answered and carries on from where it stopped.
//
// L8-1 reuses the same seed for `request_from_agent`: the colleague's answer
// replaces that call's result (`seedToolResultCheckpoint`).

import { ASK_USER_TOOL_NAME } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
import { canonicalHash } from './canonical-hash.js';
import type { TurnCheckpoint } from './types.js';

/** What the answered question's tool result says, word for word. */
export const answeredQuestionResult = (answer: string): string => `The person answered: ${answer}`;

/**
 * The asking run's final checkpoint, re-seeded for the answer run: revision 0
 * of the NEW run at generation 0 and step 0, with the last `ask_user` result
 * replaced by the answer, no terminal outcome, and its own `inputHash` over the
 * new messages. The provider descriptor keeps everything it froze and is
 * restamped with the new run's id, so the credential lease is scoped to it.
 * Returns undefined when the checkpoint holds no `ask_user` result to answer.
 */
export async function seedAnsweredQuestionCheckpoint(
  prior: TurnCheckpoint,
  input: { readonly runId: string; readonly inputMessageId: string; readonly answer: string }
): Promise<TurnCheckpoint | undefined> {
  return seedToolResultCheckpoint(prior, {
    runId: input.runId,
    inputMessageId: input.inputMessageId,
    matches: (part) => part.toolName === ASK_USER_TOOL_NAME,
    output: { type: 'text', value: answeredQuestionResult(input.answer) },
  });
}

/** A tool result's output as a model message carries it. */
export type SeededToolOutput =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'json'; readonly value: JsonObject };

type JsonObject = { readonly [key: string]: JsonValueLike };
type JsonValueLike = string | number | boolean | null | JsonObject | readonly JsonValueLike[];

/**
 * The general form (L8-1): the LAST tool result `matches` accepts is replaced
 * by `output`, and a `followUp` (the person's own message, when they spoke
 * while the run waited) is appended as the next user turn. Returns undefined
 * when no result matches.
 */
export async function seedToolResultCheckpoint(
  prior: TurnCheckpoint,
  input: {
    readonly runId: string;
    readonly inputMessageId: string;
    readonly matches: (part: {
      readonly toolName: string;
      readonly toolCallId: string;
      readonly output: unknown;
    }) => boolean;
    readonly output: SeededToolOutput;
    readonly followUp?: string;
  }
): Promise<TurnCheckpoint | undefined> {
  const replaced = replaceLastToolResult(prior.messages, input.matches, input.output);
  if (replaced === undefined) return undefined;
  const messages: ModelMessage[] =
    input.followUp === undefined
      ? replaced
      : [...replaced, { role: 'user', content: input.followUp }];
  const provider =
    prior.provider.runId === undefined ? prior.provider : { ...prior.provider, runId: input.runId };
  const {
    terminalFinishReason: _finish,
    terminalError: _error,
    terminalSuspension: _suspension,
    privateUiMessage: _private,
    ...rest
  } = prior;
  return {
    ...rest,
    runId: input.runId,
    inputMessageId: input.inputMessageId,
    revision: 0,
    generation: 0,
    stepIndex: 0,
    provider,
    messages,
    steps: [],
    uiMessages: [],
    // The hashed field list is `turn-checkpoint.ts`'s, as in crash repair.
    inputHash: await canonicalHash({
      provider,
      instructions: prior.instructions,
      runtimeContext: prior.runtimeContext,
      toolDefinitionHash: prior.toolDefinitionHash,
      maxOutputTokens: prior.maxOutputTokens,
      maxSteps: prior.maxSteps,
      messages,
      activeTools: prior.activeTools,
    }),
  };
}

function replaceLastToolResult(
  messages: readonly ModelMessage[],
  matches: Parameters<typeof seedToolResultCheckpoint>[1]['matches'],
  output: SeededToolOutput
): ModelMessage[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'tool') continue;
    const at = message.content.findLastIndex(
      (part) =>
        part.type === 'tool-result' &&
        matches({ toolName: part.toolName, toolCallId: part.toolCallId, output: part.output })
    );
    if (at === -1) continue;
    const content = message.content.map((part, position) =>
      position === at && part.type === 'tool-result' ? { ...part, output } : part
    );
    return [
      ...messages.slice(0, index),
      { ...message, content } as ModelMessage,
      ...messages.slice(index + 1),
    ];
  }
  return undefined;
}
