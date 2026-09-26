// The sentence the model reads for each refused delivery, shared by
// `message_agent` and `request_from_agent` (moved out of messenger-tools.ts
// when L8-1 added the second tool).

import type { AgentMessageRefusal } from './messenger-port.js';

/**
 * The sentence the model reads for each refusal. Compile-time constants: these
 * ride back as an ordinary result field rather than through the safe-tool-error
 * catalog, because a refused delivery is a normal outcome of a tool that
 * SUCCEEDED at deciding — nothing broke, and `{delivered:false}` says so without
 * asking the sanitizer to make an exception.
 */
export const REFUSAL_NOTES: Readonly<Record<AgentMessageRefusal, string>> = {
  unknown_agent:
    'No agent in this workspace has that name, so nothing was sent. Use one of the names listed here, or tell the user the agent they meant does not exist.',
  ambiguous_agent:
    'More than one agent answers to that name, so nothing was sent rather than guessing which colleague you meant. Say which one, using the exact id shown in the list.',
  self_message:
    'That is this agent’s own name, and an agent cannot message itself. Do the work directly instead.',
  recipient_paused:
    'That agent is paused, so it would never pick the message up. Nothing was sent — tell the user it needs to be resumed first.',
  recipient_unready:
    'That agent cannot start work right now — its model is not available on this machine — so nothing was sent and nothing was recorded. Do not try again: tell the user which agent it was and that its model needs setting up in that agent’s settings.',
  attachment_unavailable:
    'Nothing was sent: a file in attachments is not one this agent made, or it no longer exists. You can only hand over files you wrote yourself. If the user wants someone else’s file shared, ask the user to share it.',
  hop_limit:
    'You and that agent have exchanged too many messages in the last hour, so this one was not sent. Stop here and report what you have; sending again will be refused the same way.',
  delivery_failed:
    'The message was recorded in the thread you share, but that agent could not be started, so nobody is acting on it. Do not try again — tell the user this agent could not reach that one.',
  chain_budget:
    'Nothing was sent: this work has already been passed between agents as many times as one job allows. Finish with what you have, and tell the user what is still missing.',
  chain_cycle:
    'Nothing was sent: that agent is itself waiting on an answer further back in this chain, so asking it would go round in a circle. Answer with what you have instead.',
  already_waiting:
    'Nothing was sent: this job is already waiting for an answer. Ask one colleague at a time.',
};

/** The `already_waiting` note, naming the colleague when the job waits on one. */
export const alreadyWaitingNote = (colleague: string | undefined): string =>
  colleague === undefined
    ? REFUSAL_NOTES.already_waiting
    : `Nothing was sent: you're already waiting for ${colleague}'s answer; ask one colleague at a time.`;
