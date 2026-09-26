// The trusted context the messenger tools are built with (moved out of
// messenger-tools.ts so `request_from_agent` shares it without an import cycle).

import type { EffectIntentSlot } from '../../jobs/effect-slot.js';
import type { HandoverReadPort } from './handover-port.js';
import type { AgentMessageProvenance, AgentMessengerPort } from './messenger-port.js';

/**
 * Who is sending, resolved from trusted state rather than from tool input.
 *
 * `provenance` is a FUNCTION, not a value, for the reason the capability catalog
 * is (F-13): the tool set is built once per turn and then executes many calls,
 * while the run identity a message should be stamped with is resolved from live
 * gate state. A snapshot taken at build time would stamp a resumed call with the
 * wrong run — or, worse, with a run that had not been created yet.
 */
export interface AgentMessageSender {
  readonly agentId: string;
  readonly provenance?: () => AgentMessageProvenance | null;
  /** Trusted runtime-run scope used with the SDK tool-call id for retries. */
  readonly deliveryScope?: () => string | null;
  /**
   * What this run last observed at a path (its file receipts), for handing a
   * file over (L5-5). A function for F-13's reason: it must answer for the call
   * being executed, not for the moment the tool set was built.
   */
  readonly observedContent?: (path: string) => string | null | undefined;
  /**
   * The C1 slot of the call being executed (L8-1 `request_from_agent`), from
   * the runtime; null when the run holds no episode. Absent where no runtime
   * reserves calls.
   */
  readonly effectSlotFor?: (toolCallId: string) => EffectIntentSlot | null;
}

/** Runtime-only context threaded into {@link buildAgentMessengerTools}. */
export interface AgentMessengerToolContext {
  readonly messenger: AgentMessengerPort;
  readonly sender: AgentMessageSender;
  /**
   * Reads versions handed over to THIS run's agent (L5-5). Bound by
   * composition to the running agent; `read_handover` exists only when wired.
   */
  readonly handover?: HandoverReadPort;
}
