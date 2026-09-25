// The runner's approval types and their adaptation onto the SDK's `toolApproval`
// parameter, moved out of ai-sdk-model-step-runner.ts unchanged (it re-exports the types).
import type { ModelStepInput } from './types.js';

/** The closed status set the SDK's tool-approval seam understands. */
export type ToolApprovalStatusValue = 'not-applicable' | 'approved' | 'denied' | 'user-approval';

/**
 * A per-call approval query (W3 §D4). The runner threads the runtime `runId`
 * from the step input so a per-run permission gate (the desktop composition's
 * gate runtime) can decide allow/ask/deny for the EXACT tool call the SDK is
 * about to execute — before any execution or effect reservation.
 */
export interface ToolApprovalQuery {
  readonly runId: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly input: unknown;
  /** The run's agent, when the runtime identity context carries one. */
  readonly agentId?: string;
}

export type ToolApprovalResolver = (
  query: ToolApprovalQuery
) => ToolApprovalStatusValue | Promise<ToolApprovalStatusValue>;

/**
 * Adapt the runner's approval option onto the SDK's `toolApproval` parameter.
 * The record form passes through unchanged; the resolver form closes over the
 * step's run identity and is invoked by the SDK once per tool call (and again
 * at approved-resume revalidation, where only an explicit `denied` overrides
 * the user's answer).
 */
export function buildToolApprovalOption(
  option: Readonly<Record<string, ToolApprovalStatusValue>> | ToolApprovalResolver | undefined,
  input: ModelStepInput
):
  | Readonly<Record<string, ToolApprovalStatusValue>>
  | ((query: {
      toolCall: { toolName: string; toolCallId: string; input: unknown };
    }) => Promise<ToolApprovalStatusValue>)
  | undefined {
  if (option === undefined) return undefined;
  if (typeof option !== 'function') return option;
  const agentId = agentIdFromRuntimeContext(input.runtimeContext);
  return async ({ toolCall }) =>
    option({
      runId: input.runId,
      toolName: toolCall.toolName,
      toolCallId: toolCall.toolCallId,
      input: toolCall.input,
      ...(agentId === undefined ? {} : { agentId }),
    });
}

export function agentIdFromRuntimeContext(runtimeContext: unknown): string | undefined {
  if (runtimeContext === null || typeof runtimeContext !== 'object') return undefined;
  const agentId = (runtimeContext as { readonly agentId?: unknown }).agentId;
  return typeof agentId === 'string' && agentId.length > 0 ? agentId : undefined;
}
