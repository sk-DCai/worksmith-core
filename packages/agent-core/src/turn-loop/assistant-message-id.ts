import type { UIMessage } from 'ai';

import { canonicalSha256Hex } from './canonical-hash.js';
import { uiMessageId } from './turn-helpers.js';

/**
 * The identity of the assistant message one dispatch produces.
 *
 * F-61: nothing assigned one. The SDK only puts a `messageId` on its `start`
 * chunk when `toUIMessageStream` is given a `generateMessageId`, and the desktop
 * composition never passed one — so `readUIMessageStream` kept the `''` it seeds
 * state with, every assistant `uiMessage` in production carried an empty id, and
 * `message_timeline` (keyed on `(agent_run_id, message_id)`) could not record a
 * single row. Fixtures all supplied ids, so no test could see it.
 *
 * STABILITY IS THE POINT, not uniqueness. The projection is idempotent on
 * `(agent_run_id, message_id)` precisely so a resumed run that finalizes again
 * updates its row instead of minting a second one; a random id per attempt would
 * have satisfied the schema and defeated that. So the id is derived, never
 * generated:
 *
 *   - `(runId, stepIndex)` is the durable coordinate of a generation. A provider
 *     retry advances `generation` and a crash-resume re-dispatches from the same
 *     committed checkpoint — neither moves `stepIndex`, so both re-derive the id
 *     the lost attempt would have had.
 *   - An APPROVAL resume is the one case where the coordinate moves without the
 *     message changing: the resumed dispatch runs at `stepIndex + 1` but
 *     CONTINUES the suspended message (`ModelStepInput.resumeUiMessage`), and the
 *     turn loop RECONCILES that message rather than appending a copy. Its own id
 *     is therefore the durable identity and wins over the derivation.
 *
 * D-63 adds the other half of that resume: the suspended message is continued
 * under its own id, and everything the model writes AFTER the gate is a NEW
 * message under {@link postResumeAssistantMessageId}. Before D-63 both halves
 * shared one id, so the pre-gate and post-gate prose merged into a single bubble
 * and a single durable row.
 */
export async function assistantMessageIdFor(input: {
  readonly runId: string;
  readonly stepIndex: number;
  readonly resumeUiMessage?: UIMessage;
}): Promise<string> {
  const resumed = input.resumeUiMessage ? uiMessageId(input.resumeUiMessage) : '';
  if (resumed) return resumed;
  return postResumeAssistantMessageId(input);
}

/**
 * The id of the message a resumed dispatch writes ITS OWN words under (D-63).
 *
 * The resumed generation does two things at once: it finishes the suspended
 * message (the approved call's output lands on the tool part that is already
 * there) and then it keeps talking. Those are two messages, not one — "in one
 * run you get message, then tool call, tool call, message" — so the prose after
 * the gate gets the coordinate the resumed dispatch actually runs at,
 * `(runId, stepIndex)`, which is DISTINCT from the suspended message's own
 * derivation at the earlier step index and stable across a crash-resume of the
 * same step.
 *
 * It is the plain derivation above with the resume seed ignored, named because
 * two seams have to agree on it without passing it between themselves: the chunk
 * normalizer stamps it on the post-resume `start`, and the turn loop stamps it on
 * the message it splits out of the collected one.
 */
export async function postResumeAssistantMessageId(input: {
  readonly runId: string;
  readonly stepIndex: number;
}): Promise<string> {
  const digest = await canonicalSha256Hex({ runId: input.runId, stepIndex: input.stepIndex });
  // Same shape as the desktop composition's `stableId`, and within
  // `runtimeIdSchema` whatever the run id looks like — the id rides the public
  // `start` chunk, which the protocol validates.
  return `assistant-msg-${digest.slice(0, 32)}`;
}
