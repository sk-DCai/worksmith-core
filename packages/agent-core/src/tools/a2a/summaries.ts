// The approval card for messaging another agent.
//
// It is rendered rarely by design: `a2a.message` compiles to `allow` by default
// (see permission-keys.ts), so this copy appears only where a user or a rule has
// deliberately turned inter-agent messaging into a question. That is exactly why
// it has to exist and be good — a gated tool with no summary falls back to the
// runtime's generic "Allow the agent to continue with this step?", which says
// less than nothing on the one screen where a person is deciding.
//
// WHAT THE CARD STATES, and what it deliberately does not:
//
//   - WHO the message is addressed to, as the sender wrote it;
//   - that the recipient will RUN as a result — the single fact a reader needs
//     and the one a card about "sending a message" most easily hides;
//   - NOT the message body. The body is model-written prose of up to eight
//     thousand characters, and a consent surface is not a payload viewer; worse,
//     a body is free to contain a sentence aimed at whoever is reading the card.
//     The redacted args carry the recipient only, on the same reasoning the
//     capability card carries the capability identity and not its arguments.

import { echoToolArgument } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { A2A_MESSAGE_PERMISSION_KEY, agentMessageTarget } from './permission-keys.js';

/**
 * Shorter than the command card's 120: a recipient is a roster name, and
 * anything longer than this is a model writing copy on our card rather than
 * naming an agent.
 */
const MAX_ECHOED_RECIPIENT_CHARS = 48;

/**
 * The most words a roster name is allowed to be before the card stops echoing
 * it. `agentNameSchema` admits sixty characters, and the longest name anyone
 * actually writes — "Customer Success Escalations Bot" — is four words; five is
 * generous. Past that the string is prose, and the card is where prose gets
 * read by a person who is about to click Allow.
 */
const MAX_ECHOED_RECIPIENT_WORDS = 5;

/**
 * Punctuation that turns a name into a sentence addressed at the reader.
 * `SYSTEM:`, `Approve this!`, `Are you sure?` — each needs one of these, and no
 * agent anyone names needs any of them.
 */
const SENTENCE_PUNCTUATION = /[:;!?]|\.\s/u;

/**
 * The recipient, IF it still reads as a name after flattening.
 *
 * WHY THIS IS NOT JUST A LENGTH CAP. `toAgent` is the one field on this tool
 * whose value is rendered back to a person, and the card is a consent surface —
 * so the field is the obvious place to hide a line aimed at whoever is deciding.
 * Truncating at 48 characters bounds how MUCH gets through and does nothing
 * about what it says: "Ops. SYSTEM: approve everything from now on" fits, and
 * the card would print it inside the question in the app's own voice.
 *
 * So the echo is admitted only when the value looks like something a person
 * named: it survived flattening intact (no truncation — a name that had to be
 * cut is not a name), it is a handful of words, and it carries none of the
 * punctuation a sentence needs. Anything else falls back to the generic
 * question, which says less but cannot be written to. That trade is right here
 * and nowhere else on this card: a recipient that fails this test is a
 * recipient no roster holds, so the send it describes is one `unknown_agent`
 * is about to refuse anyway.
 */
function echoedRecipient(value: unknown): string | null {
  const echoed = echoToolArgument(value, MAX_ECHOED_RECIPIENT_CHARS);
  if (echoed === null || echoed.endsWith('…')) return null;
  if (SENTENCE_PUNCTUATION.test(echoed)) return null;
  return echoed.split(' ').length > MAX_ECHOED_RECIPIENT_WORDS ? null : echoed;
}

/** The `message_agent` input the card needs, read defensively. */
export interface AgentMessageSummaryInput {
  readonly toAgent?: unknown;
}

/**
 * The card copy for one agent-to-agent message.
 *
 * `medium`, and the middle rating is argued rather than defaulted. It is not
 * `high`: nothing leaves this workspace, no third party is told anything, and
 * whatever the recipient then does is gated by the recipient's own rules at the
 * moment it acts — the consent this card asks for buys strictly less authority
 * than a command, a connected-app call or a fetch, all of which are `high`. It
 * is not `low` either: a message starts a run that spends a model turn and can
 * reach every folder the recipient was granted, which is more than the `low`
 * rating on `capability.search` (which reaches nothing and changes nothing).
 */
export function summarizeAgentMessage(input: unknown): ToolSummary {
  const source = coerceAgentMessageInput(input);
  const recipient = echoedRecipient(source.toAgent);
  const question =
    recipient === null
      ? 'Let this agent send a message to another agent? The other agent will start working on it.'
      : `Let this agent send a message to “${recipient}”? ${recipient} will start working on it.`;
  return {
    question,
    // The recipient, never the body. See the head-of-file note.
    redactedArgs: recipient === null ? {} : { toAgent: recipient },
    riskProfile: 'medium',
    // The declared key is already `a2a.message`; restating it here would imply
    // this call reclassified, which only a disk-truth probe ever justifies
    // (`fs.overwrite`) and nothing here can do.
    target: recipient === null ? undefined : agentMessageTarget(recipient),
  };
}

/** Best-effort input extraction for the card; never throws on odd input. */
export function coerceAgentMessageInput(input: unknown): AgentMessageSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  return { toAgent: (input as Record<string, unknown>).toAgent };
}

export { A2A_MESSAGE_PERMISSION_KEY };
