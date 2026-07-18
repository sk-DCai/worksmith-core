// These local boundary types graduate to @worksmith/capability-protocol later.
export interface AssembleContextHooks {
  readonly compactMessages?: (
    messages: ReadonlyArray<unknown>,
    limits: { readonly maxBytes?: number; readonly maxMessages?: number }
  ) => ReadonlyArray<unknown>;
  readonly truncateToolArgs?: (messages: ReadonlyArray<unknown>) => ReadonlyArray<unknown>;
  readonly summarizeHistory?: (messages: ReadonlyArray<unknown>) => Promise<{
    readonly summary: string;
    readonly offloadedPath: string;
    readonly offloadedMessageCount: number;
    readonly offloadedByteCount: number;
  }>;
  readonly offloadHistory?: (messages: ReadonlyArray<unknown>) => Promise<{
    readonly offloadedPath: string;
    readonly offloadedMessageCount: number;
    readonly offloadedByteCount: number;
  }>;
}
