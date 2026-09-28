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
  untrustedFileName,
} from './thread-context.js';

/**
 * One file handed over with an answer (L8-2): an exact version granted to the
 * asker, which it reads with `read_handover` by `artifactId` and `version`.
 * A type alias, not an interface, so the result stays a JSON value.
 */
export type RequestAnswerArtifact = {
  /** The colleague's own file name: NOT trusted, so the result carries it wrapped. */
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly artifactId: string;
  readonly version: number;
};

/** How a wait ended, with what the result needs to say. */
export type RequestAnswer =
  /** The colleague answered: its reply run's closing words, or a message it sent back (Q3). */
  | {
      readonly kind: 'reply' | 'explicit';
      readonly body: string;
      /** The files that came with the answer (L8-2), newest first. */
      readonly artifacts: readonly RequestAnswerArtifact[];
    }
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
      /** Files handed over with the answer (L8-2). A checkpoint from before L8-2 carries []. */
      readonly artifacts: readonly RequestAnswerArtifact[];
    }
  | {
      readonly answered: false;
      readonly reason: 'no-reply' | 'failed' | 'deadline' | 'person-spoke';
      readonly note: string;
    };

/**
 * What a defensively cut A2A body ends with (L8-3): the ask, a message sent
 * back, and this re-slice are already bounded upstream, so it should never show;
 * when it does, it says only what happened. The desktop clamp uses it too.
 */
export const MESSAGE_CLAMP_NOTE = `\n\n[Message cut at ${A2A_LIMITS.bodyCharacters.toLocaleString('en-GB')} characters.]`;

/** A body within the thread bound, never cut without the note. */
function withinBound(body: string): string {
  return body.length <= A2A_LIMITS.bodyCharacters
    ? body
    : `${body.slice(0, A2A_LIMITS.bodyCharacters - MESSAGE_CLAMP_NOTE.length)}${MESSAGE_CLAMP_NOTE}`;
}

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
          withinBound(answer.body),
          [UNTRUSTED_AGENT_MESSAGE_TAG]
        )}${UNTRUSTED_AGENT_MESSAGE_CLOSE}`,
        artifacts: answer.artifacts.map((artifact) => ({
          ...artifact,
          name: untrustedFileName(artifact.name),
        })),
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
