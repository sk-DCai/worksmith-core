// These local boundary types graduate to @worksmith/capability-protocol later.
/**
 * History hooks are validated by `assembleStepContext` and MUST satisfy:
 * - `retainedMessages` is an exact in-order subsequence of the input messages
 *   (same values; no rewrites, reorders, or inventions).
 * - `offloadedMessageCount` equals the number of input messages removed.
 * - `offloadedByteCount` equals the sum of each removed message's standalone
 *   JSON serialization measured in UTF-8 bytes
 *   (`new TextEncoder().encode(JSON.stringify(message)).byteLength`).
 * - Tool-call/tool-result pairs PRESENT IN THE INPUT are never split across the
 *   retained boundary. A call whose result has not arrived yet (an approval
 *   suspended mid-step) is not a pair, so retaining or dropping it is legal.
 * A violation throws and fails the turn (fail-loud by design — a broken hook
 * would otherwise corrupt the model's context or the offload accounting).
 */
export interface AssembleContextHooks {
  readonly compactMessages?: (
    messages: ReadonlyArray<unknown>,
    limits: { readonly maxBytes?: number; readonly maxMessages?: number }
  ) => ReadonlyArray<unknown>;
  readonly truncateToolArgs?: (messages: ReadonlyArray<unknown>) => ReadonlyArray<unknown>;
  readonly summarizeHistory?: (messages: ReadonlyArray<unknown>) => Promise<{
    readonly summary: string;
    readonly retainedMessages: ReadonlyArray<unknown>;
    readonly offloadedPath: string;
    readonly offloadedMessageCount: number;
    readonly offloadedByteCount: number;
  }>;
  readonly offloadHistory?: (messages: ReadonlyArray<unknown>) => Promise<{
    readonly retainedMessages: ReadonlyArray<unknown>;
    readonly offloadedPath: string;
    readonly offloadedMessageCount: number;
    readonly offloadedByteCount: number;
  }>;
}
