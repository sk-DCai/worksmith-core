import { canonicalHash } from './canonical-hash.js';

const encoder = new TextEncoder();

/**
 * A versioned, length-delimited tuple prevents ambiguous concatenations such
 * as (`a:b`, `c`) and (`a`, `b:c`) from sharing an operation identity.
 */
export async function toolOperationId(input: {
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly inputHash: string;
}): Promise<string> {
  const tuple = [input.runId, input.toolCallId, input.toolName, input.inputHash].map((value) => ({
    byteLength: encoder.encode(value).byteLength,
    value,
  }));
  return `toolop:v1:${await canonicalHash({ version: 1, tuple })}`;
}
