// What the SDK's per-generation chunk lifecycles become on the run's PUBLIC and
// DURABLE stream.
//
// D-63 SUPERSEDES W1 HERE, and the reason is the product: "in one run you get
// message, then tool call, tool call, tool call, message, tool call… We should
// ideally show messages here." W1 normalized every generation into ONE message
// lifecycle per run — later `start` chunks were dropped — so a five-step turn
// arrived as one growing bubble and the intermediate prose the model wrote
// between tool calls had nowhere to be. A turn is now a CONVERSATION: one
// message per model step, each carrying the step-scoped id the runtime already
// mints (`assistant-message-id.ts`), which is also the id the durable transcript
// rows are keyed by — so live and cold agree message for message.
//
// WHAT SEALS A MESSAGE. The next message's `start`, or the run's terminal chunk.
// There is deliberately no per-message `finish`: an intermediate
// `finish(tool-calls)` is still normalized away, so "the run ended" and "this
// message ended" stay different facts and a stream that stops on an intermediate
// finish is still not a complete run (`uiMessageChunkSequenceSchema`).
//
// THE APPROVAL RESUME is the one place the chunks do not line up with the
// messages by themselves. The resumed dispatch CONTINUES the suspended message —
// its tool part lives there, and the durable stream still holds that message's
// unclosed `start-step` — but the prose the model writes AFTER the gate is a new
// message (D-63 §4.2), so this module holds a synthetic opening
// (`finish-step` → `start(post-resume id)` → `start-step`) and flushes it
// immediately before the first chunk that ADDS a part. That is exactly the
// boundary `resumedAssistantMessages` splits the collected message on, so the
// stream and the durable rows cut in the same place.

import type { UIMessageChunk } from 'ai';
import { vendorChunkFromMirror } from './vendor-chunk.js';

export interface RunLifecycleState {
  started: boolean;
  terminal: boolean;
  /**
   * The approval ids this generation has requested and not yet answered. A SET
   * rather than a flag because one model step can raise SEVERAL approvals
   * (F-62): with a boolean, a sibling call the ruleset denied inside the same
   * step answered its own automatic request and cleared the flag, so the
   * `finish-step` closed the durable step while a real card was still pending.
   */
  readonly pendingApprovalIds: Set<string>;
  /** Tool calls already closed by a `tool-output-denied`, so it is emitted once. */
  readonly deniedClosed: Set<string>;
  /**
   * The durable stream already holds an unclosed `start-step` from the
   * suspended generation (approval resume). The resumed generation CONTINUES
   * that step: its own `start-step` is dropped once, while its `finish-step`
   * must go through to close the durable step before the terminal chunk.
   */
  stepAlreadyOpen: boolean;
  /**
   * D-63: the chunks that close the suspended message and open the post-resume
   * one, held until the resumed generation writes its first new part. `null`
   * outside an approval resume, and cleared once flushed — a resume that adds
   * nothing of its own leaves the suspended message as the turn's last word.
   */
  pendingMessageOpening: readonly UIMessageChunk[] | null;
}

export function initialRunLifecycleState(): RunLifecycleState {
  return {
    started: false,
    terminal: false,
    pendingApprovalIds: new Set<string>(),
    deniedClosed: new Set<string>(),
    stepAlreadyOpen: false,
    pendingMessageOpening: null,
  };
}

/**
 * The synthetic opening a resumed generation owes its stream before its own
 * words: close the suspended message's step, open the post-resume message under
 * its own id, open that message's step.
 *
 * Built here rather than at the call site so the three chunks and the rule that
 * flushes them stay in one file. Validated through the protocol mirror, like
 * every other chunk this package constructs.
 */
export function postResumeMessageOpening(messageId: string): readonly UIMessageChunk[] {
  return [
    vendorChunkFromMirror({ type: 'finish-step' }),
    vendorChunkFromMirror({ type: 'start', messageId }),
    vendorChunkFromMirror({ type: 'start-step' }),
  ];
}

/**
 * Whether this chunk ADDS a part to the assistant message — the D-63 message
 * boundary on a resume.
 *
 * A resumed generation's first chunks belong to the SUSPENDED message: the
 * awaited tool output updates the part that is already there, and an approval
 * response answers a request already recorded. Only a new text, reasoning or
 * tool-call part is something the resumed dispatch produced itself, and that is
 * where the next message begins.
 */
function opensNewPart(chunk: UIMessageChunk): boolean {
  return (
    chunk.type === 'text-start' ||
    chunk.type === 'reasoning-start' ||
    chunk.type === 'tool-input-start' ||
    chunk.type === 'tool-input-available'
  );
}

/**
 * One raw SDK chunk as the run's stream should carry it: zero chunks when the
 * lifecycle absorbs it, one normally, or the flushed message opening followed by
 * the chunk that triggered it.
 *
 * A durability reset changes `generation` and therefore starts a fresh state.
 */
export function normalizeRunLifecycleChunk(
  chunk: UIMessageChunk,
  state: RunLifecycleState
): readonly UIMessageChunk[] {
  if (chunk.type === 'start') {
    if (!state.started) {
      state.started = true;
      return [chunk];
    }
    // A resumed generation's own `start` names the message it CONTINUES, which
    // the stream already opened; the post-resume message opens later, under its
    // own id, from `pendingMessageOpening`.
    if (state.pendingMessageOpening !== null) return [];
    // D-63: every other later generation is the next message of the run.
    return [chunk];
  }
  if (chunk.type === 'start-step') {
    if (state.pendingApprovalIds.size > 0) return [];
    if (state.stepAlreadyOpen) {
      // The resumed generation continues the durable open step exactly once.
      state.stepAlreadyOpen = false;
      return [];
    }
    return [chunk];
  }
  if (chunk.type === 'tool-approval-request') state.pendingApprovalIds.add(chunk.approvalId);
  if (chunk.type === 'tool-approval-response') state.pendingApprovalIds.delete(chunk.approvalId);
  if (chunk.type === 'tool-output-denied') {
    // The SDK emits its own denied output when a RESUMED step carries the
    // refusal; the synthesized one below covers a refusal decided inside the
    // step. Whichever arrives first closes the part, and the other is dropped.
    if (state.deniedClosed.has(chunk.toolCallId)) return [];
    state.deniedClosed.add(chunk.toolCallId);
    return [chunk];
  }
  if (chunk.type === 'finish-step' && state.pendingApprovalIds.size > 0) return [];
  if (chunk.type === 'finish' && chunk.finishReason === 'tool-calls') return [];
  // The SDK still closes its step after the terminal `error` it emits for a
  // stream failure. The durable lifecycle refuses anything past a terminal
  // chunk, and that refusal used to be recorded as what happened to the run
  // (`durable_chunk_refused`) in place of the provider error that caused it.
  if (state.terminal && (chunk.type === 'finish-step' || chunk.type === 'finish')) return [];
  if (chunk.type === 'finish' || chunk.type === 'error' || chunk.type === 'abort') {
    state.terminal = true;
    // A run that ends without adding a part after the gate keeps the suspended
    // message as its last word rather than opening an empty one.
    state.pendingMessageOpening = null;
    return [chunk];
  }
  const opening = state.pendingMessageOpening;
  if (opening !== null && state.pendingApprovalIds.size === 0 && opensNewPart(chunk)) {
    state.pendingMessageOpening = null;
    return [...opening, chunk];
  }
  return [chunk];
}
