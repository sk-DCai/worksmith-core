// What a SENDER's next turn is told about the pair threads it wrote into.
//
// THE DEFECT THIS EXISTS FOR (F-A2A-1). `message_agent` starts the recipient's
// own run, and the reply is harvested into the pair thread when that run
// settles — and then nothing carried it any further. The thread is a display
// surface (both desks read it) and the recipient's NEXT run gets it as prompt
// history, but the agent that asked never saw it: its later turns replayed its
// own transcript, which holds "I've asked Rex" and not one word Rex said. Asked
// "what did Rex send back?", the front-door agent answered "nothing yet" and
// sent the message again, with Rex's answer sitting in the thread the whole
// time. The chief-of-staff pattern — ask a colleague, bring the answer back —
// was structurally impossible rather than merely unreliable.
//
// THE PATTERN IS THE ROOM BLOCK (`groups/group-room-context.ts`), applied to the
// pair threads a task wrote into instead of a room: a second window laid beside
// the agent's own replayed history, roster-attributed, delimiter-escaped, with
// disclosed cuts, occupying model MESSAGES rather than a system fragment. And
// the threat is the one `thread-context.ts` names: the peer's words may repeat a
// web page it just read, so they travel inside the same untrusted wrapper the
// recipient reads the sender's words in.
//
// THE UNIT IS AN ASK, NOT A LINE. A pair thread is shared by every task the two
// agents ever talked from — today's DM, last week's routine, the peer's hidden
// reply run — so a block that relayed "the thread's recent lines" told a DM it
// had said what its routine said. What the caller hands over is each ask THIS
// conversation sent, with exactly the answers the ledger ties to it; other
// tasks' asks in the same pair are not this conversation's business.
//
// WHAT NEVER APPEARS IN THE ASSISTANT ROLE. A colleague's reply is relayed
// inside the user-role block, never emitted as an assistant message — an
// assistant message is a claim that THIS agent said that. The assistant half of
// the pair is a bracketed record note, as `GROUP_ROOM_RECORD_NOTE` is.
//
// AN UNANSWERED ASK SAYS SO, PER ASK. The live drive's second failure was the
// re-send: the sender could not tell "no reply yet" from "no reply visible to
// me", and guessed. Each ask carries what the delivery ledger says about it, so
// "Rex hasn't answered yet" is a fact the runtime asserted about THAT ask and
// never a fact the model inferred from silence — and an ask that wanted no
// answer is never presented as one still owed.
//
// SCOPE. Pure — no database, no clock, no ids. The desktop history port supplies
// the roster names, the bounded asks and the ledger state; this decides only
// how they are said.

import type { ModelMessage } from 'ai';
import { escapeDelimiterTags } from '../../shared/untrusted-text.js';
import {
  handedOverFileLines,
  type ThreadContextAttachment,
  UNTRUSTED_AGENT_MESSAGE_CLOSE,
  UNTRUSTED_AGENT_MESSAGE_NOTICE,
  UNTRUSTED_AGENT_MESSAGE_OPEN,
  UNTRUSTED_AGENT_MESSAGE_TAG,
} from './thread-context.js';

/**
 * What one sender turn may read of the threads it wrote into.
 *
 * The same clamps the room block spends, restated here because this is a THIRD
 * window beside the agent's own history and the room, and every window is
 * resent on every turn.
 *
 * - `threads` (4) — pair threads this conversation has written into, newest
 *   first. A front door fans out to a few colleagues, not a roster.
 * - `asks` (4) — this conversation's newest asks in one thread, each with its
 *   answers. Four covers an exchange and a follow-up or two; a conversation
 *   that has asked one colleague more than that is re-sending.
 * - `messageCharacters` (1,000) — per-message clamp applied BEFORE the budget,
 *   disclosed with a marker.
 * - `blockCharacters` (6,000) — the whole block, spent newest thread first and
 *   newest ask first, keeping whole asks (an ask and its answers together).
 */
export const PAIR_REPLY_CONTEXT_LIMITS = {
  threads: 4,
  asks: 4,
  messageCharacters: 1_000,
  blockCharacters: 6_000,
  truncationMarker: ' […rest of this message omitted]',
} as const;

/**
 * What the block says about an ask that has no answer in the record.
 *
 * All three describe the LEDGER, never the world: `awaiting` is a delivery
 * whose recipient run has not reached a terminal state (queued, executing, or
 * suspended for an approval); `silent` is one whose run finished and was
 * harvested with nothing to harvest; `fyi` is one the sender marked as wanting
 * no answer, so nothing is owed and nothing should be waited for. None is
 * something the peer said, so none goes inside a wrapper.
 */
export const PAIR_REPLY_NOTES = {
  awaiting: (peerName: string): string =>
    `[${peerName} has not answered this yet — its run is still in progress or waiting on an approval. Say the answer has not arrived; do not send the message again unless the user asks you to.]`,
  silent: (peerName: string): string =>
    `[${peerName} finished working on this without writing a reply.]`,
  fyi: (peerName: string): string =>
    `[${peerName} has this message. You did not ask for an answer, so none is owed.]`,
} as const;

/**
 * The assistant half of the pair. It describes the record and says nothing in
 * the agent's voice, exactly as `GROUP_ROOM_RECORD_NOTE` does.
 */
export const PAIR_REPLY_RECORD_NOTE =
  '[Worksmith supplied the record above from the threads you share with other agents. It is the record of those threads, not a reply you gave.]';

/**
 * One line the record ties to an ask.
 *
 * - `peer` — the colleague's harvested reply, or a message it sent back from
 *            the run that handled the ask.
 * - `app`  — a line Worksmith wrote for that delivery (it failed). Already
 *            bracketed, already in the app's voice, and NOT wrapped: it is the
 *            runtime's own annotation, and inside the wrapper it would inherit
 *            the untrusted status of the words it explains.
 */
export interface PairReplyAnswer {
  readonly from: 'peer' | 'app';
  readonly body: string;
  /** Files the peer handed over with this answer (L8-2), granted to this agent. */
  readonly attachments?: readonly ThreadContextAttachment[];
}

/** One message THIS conversation sent, with what the ledger ties to it. */
export interface PairReplyAsk {
  readonly body: string;
  /** Oldest first. Empty when nothing has answered. */
  readonly answers: readonly PairReplyAnswer[];
  /**
   * How the ask stands when it has no answers — see {@link PAIR_REPLY_NOTES}.
   * Ignored when `answers` is non-empty: an answer in the record outranks any
   * state the ledger carries about the run that gave it.
   */
  readonly owed: 'awaiting' | 'silent' | 'fyi' | null;
}

export interface PairReplyExchange {
  /** The colleague's roster name — never read from a message body. */
  readonly peerName: string;
  /**
   * This conversation's asks in this thread, OLDEST FIRST. May exceed
   * {@link PAIR_REPLY_CONTEXT_LIMITS.asks}; the builder trims and discloses.
   */
  readonly asks: readonly PairReplyAsk[];
  /**
   * Whether the CALLER's own read already left older asks of this conversation
   * behind. The builder cannot see past what it was given, so a bounded reader
   * says so here rather than presenting its window as the whole exchange.
   */
  readonly cut: boolean;
}

export interface PairReplyContextInput {
  readonly selfName: string;
  /** Threads this conversation wrote into, NEWEST FIRST. */
  readonly exchanges: readonly PairReplyExchange[];
  /** Whether the caller's own thread search stopped before it ran out of threads. */
  readonly moreThreads: boolean;
}

/**
 * The pair-thread block a sender's turn reads, as the two messages it occupies.
 *
 * ONE user message and one bracketed assistant note. The caller appends them
 * AFTER the agent's own replayed history, so the model reads its own
 * conversation, then what its colleagues have said since, then the live
 * question — the record lands beside the question it most often answers.
 * Returns nothing for no exchanges: an agent that has not messaged anyone from
 * this conversation runs exactly the prompt it runs today.
 */
export function buildPairReplyContextMessages(
  input: PairReplyContextInput
): readonly ModelMessage[] {
  const kept = withinBlockBudget(input.exchanges.slice(0, PAIR_REPLY_CONTEXT_LIMITS.threads));
  if (kept.length === 0) return [];
  const lines: string[] = [
    `You are ${input.selfName}. Below are the messages you have sent to other agents from this conversation, through message_agent, and what came back for each. When the user asks what a colleague said or sent back, answer from this record and say who said it. Do not send the same message again unless the user asks you to.`,
    '',
    UNTRUSTED_AGENT_MESSAGE_NOTICE,
  ];
  for (const exchange of kept) {
    lines.push('', `With ${exchange.peerName}:`);
    if (exchange.cut) {
      lines.push(
        `(the ${exchange.asks.length} most recent messages you sent ${exchange.peerName} from here; older ones are not shown)`
      );
    }
    for (const ask of exchange.asks) {
      lines.push('', `You said to ${exchange.peerName}:`, wrapUntrusted(ask.body));
      for (const answer of ask.answers) {
        if (answer.from === 'peer') {
          lines.push(`${exchange.peerName} answered:`, wrapUntrusted(answer.body));
          lines.push(...handedOverLines(exchange.peerName, answer.attachments ?? []));
        } else {
          lines.push('Worksmith noted:', answer.body);
        }
      }
      if (ask.answers.length === 0 && ask.owed !== null) {
        lines.push(PAIR_REPLY_NOTES[ask.owed](exchange.peerName));
      }
    }
  }
  if (input.moreThreads || kept.length < input.exchanges.length) {
    lines.push('', 'Older threads with other agents are not shown.');
  }
  return [
    { role: 'user', content: lines.join('\n') },
    { role: 'assistant', content: PAIR_REPLY_RECORD_NOTE },
  ];
}

/**
 * Clamp every message, then spend the block budget newest thread first and,
 * inside a thread, newest ask first — keeping whole asks, an ask and its
 * answers together. So the newest ask in the newest thread always survives
 * (one ask with its answers is far under the block bound), what is kept of a
 * thread is a contiguous suffix of this conversation's asks in it, and an ask
 * that does not fit ends the walk.
 */
function withinBlockBudget(exchanges: readonly PairReplyExchange[]): readonly PairReplyExchange[] {
  const kept: PairReplyExchange[] = [];
  let spent = 0;
  for (const exchange of exchanges) {
    const window = exchange.asks.slice(-PAIR_REPLY_CONTEXT_LIMITS.asks).map(clampAsk);
    const asks: PairReplyAsk[] = [];
    for (let index = window.length - 1; index >= 0; index -= 1) {
      const ask = window[index];
      if (ask === undefined) continue;
      const cost =
        ask.body.length +
        ask.answers.reduce(
          (total, answer) =>
            total +
            answer.body.length +
            handedOverLines('', answer.attachments ?? []).join('\n').length,
          0
        );
      if (spent + cost > PAIR_REPLY_CONTEXT_LIMITS.blockCharacters) break;
      spent += cost;
      asks.unshift(ask);
    }
    if (asks.length === 0) break;
    kept.push({
      peerName: exchange.peerName,
      asks,
      cut: exchange.cut || asks.length < exchange.asks.length,
    });
  }
  return kept;
}

function clampAsk(ask: PairReplyAsk): PairReplyAsk {
  return {
    body: clampMessage(ask.body),
    answers: ask.answers.map((answer) => ({ ...answer, body: clampMessage(answer.body) })),
    owed: ask.owed,
  };
}

/** The files an answer handed over, as `read_handover` takes them (L8-2); none, no lines. */
function handedOverLines(
  peerName: string,
  attachments: readonly ThreadContextAttachment[]
): readonly string[] {
  if (attachments.length === 0) return [];
  return [
    `${peerName} handed you ${attachments.length === 1 ? 'a file' : `${attachments.length} files`} with this answer. Read one with read_handover, giving its artifactId and version exactly as listed:`,
    ...handedOverFileLines(attachments),
  ];
}

/** Clamp one relayed message, disclosing the cut rather than hiding it. */
function clampMessage(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= PAIR_REPLY_CONTEXT_LIMITS.messageCharacters) return trimmed;
  return `${trimmed.slice(0, PAIR_REPLY_CONTEXT_LIMITS.messageCharacters)}${
    PAIR_REPLY_CONTEXT_LIMITS.truncationMarker
  }`;
}

/** The same wrapper the recipient reads the sender's words in. */
function wrapUntrusted(body: string): string {
  return `${UNTRUSTED_AGENT_MESSAGE_OPEN}${escapeDelimiterTags(body, [
    UNTRUSTED_AGENT_MESSAGE_TAG,
  ])}${UNTRUSTED_AGENT_MESSAGE_CLOSE}`;
}
