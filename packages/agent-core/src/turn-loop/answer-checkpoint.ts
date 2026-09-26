// L1-8b: the checkpoint an answered task question continues from.
//
// A task agent's `ask_user` ends its run: the run settles, the task waits for
// the person, and the question's tool result tells the model the answer "arrives
// as their next message". A delegated task's earlier runs are not replayed as
// history, so the answer cannot simply arrive as a new run's prompt. Instead the
// answer run starts from the asking run's FINAL checkpoint, with that tool
// result replaced by the person's answer: the model reads its own question
// answered and carries on from where it stopped.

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
  const messages = replaceLastAskUserResult(prior.messages, answeredQuestionResult(input.answer));
  if (messages === undefined) return undefined;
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

function replaceLastAskUserResult(
  messages: readonly ModelMessage[],
  text: string
): ModelMessage[] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'tool') continue;
    const at = message.content.findLastIndex(
      (part) => part.type === 'tool-result' && part.toolName === ASK_USER_TOOL_NAME
    );
    if (at === -1) continue;
    const content = message.content.map((part, position) =>
      position === at && part.type === 'tool-result'
        ? { ...part, output: { type: 'text' as const, value: text } }
        : part
    );
    return [...messages.slice(0, index), { ...message, content }, ...messages.slice(index + 1)];
  }
  return undefined;
}
