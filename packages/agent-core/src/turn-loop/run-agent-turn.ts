// Provenance: ported from revsmith turn-loop/run-agent-turn.ts; Convex/org tenancy removed, employees renamed to agents, and the orchestration split under the file budget.
import type { ModelMessage, ToolSet } from 'ai';

import { err, ok, type Result } from '../shared/result.js';
import { assembleStepContext } from './context-compaction.js';
import {
  loadedToolNamesFromSteps,
  prepareStepMessages,
  selectTaskActiveToolNames,
} from './prepare-task-step.js';
import { createSpawnSubagentTool, createSubagentRunner } from './subagent-runner.js';
import { finalizeAgentTurn } from './turn-finalization.js';
import { checkCancellation, formatZodError, stepToolNames } from './turn-helpers.js';
import { captureUserEvidence, prepareAgentTurn } from './turn-preparation.js';
import {
  type AgentStreamResult,
  type RunAgentTurnError,
  type RunAgentTurnInput,
  RunAgentTurnInputSchema,
  type RunAgentTurnPorts,
  type RunAgentTurnResult,
} from './types.js';

const DEFAULT_MAX_OUTPUT_TOKENS = 2_048;
const DEFAULT_MAX_STEPS = 50;
const DEFAULT_DIGEST_LIMIT = 5;

export interface RunAgentTurnOptions {
  readonly maxOutputTokens?: number;
  readonly maxSteps?: number;
  readonly digestLimit?: number;
  readonly now?: () => number;
  readonly onToolStepFinish?: (toolNames: readonly string[]) => Promise<void>;
  readonly enableSubagents?: boolean;
}

export async function runAgentTurn(
  rawInput: RunAgentTurnInput,
  ports: RunAgentTurnPorts,
  options: RunAgentTurnOptions = {}
): Promise<Result<RunAgentTurnResult, RunAgentTurnError>> {
  const parsed = RunAgentTurnInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return err({
      kind: 'validation',
      message: formatZodError(parsed.error),
      cause: parsed.error,
    });
  }
  const turn = parsed.data;
  const now = options.now ?? Date.now;
  const runId = ports.runtimeMetadata.getRunId();
  if (turn.agentRunId !== runId) {
    return err({
      kind: 'validation',
      message: `agentRunId does not match runtime metadata: ${turn.agentRunId}`,
    });
  }

  await captureUserEvidence({ turn, ports, runId, now: now() });
  const earlyCancellation = await checkCancellation(ports);
  if (earlyCancellation) return ok(earlyCancellation);

  const extendTools = options.enableSubagents
    ? (tools: ToolSet, modelId: string): ToolSet => ({
        ...tools,
        ...createSpawnSubagentTool({
          runner: createSubagentRunner({
            parentPorts: ports,
            runTurn: runAgentTurn,
            base: {
              agentId: turn.agentId,
              conversationId: turn.conversationId,
              ...(turn.userId ? { userId: turn.userId } : {}),
              ...(turn.projectId ? { projectId: turn.projectId } : {}),
              modelId,
            },
            now,
          }),
          parentAgentRunId: runId,
        }),
      })
    : undefined;
  const prepared = await prepareAgentTurn({
    turn,
    ports,
    digestLimit: options.digestLimit ?? DEFAULT_DIGEST_LIMIT,
    runId,
    now,
    ...(extendTools ? { extendTools } : {}),
  });
  if (!prepared.ok) return err(prepared.error);

  const tools = prepared.value.tools;
  const preStreamCancellation = await checkCancellation(ports);
  if (preStreamCancellation) return ok(preStreamCancellation);

  const availableToolNames = Object.keys(tools);
  const messages: readonly ModelMessage[] = [
    ...prepared.value.history,
    { role: 'user', content: prepared.value.userContent },
  ];

  let streamResult: AgentStreamResult;
  try {
    streamResult = await ports.streamWriter.runAgentStream({
      modelId: prepared.value.modelId,
      instructions: prepared.value.instructions,
      messages,
      tools,
      maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
      runtimeContext: prepared.value.identity,
      toolsContext: Object.fromEntries(
        Object.keys(tools).map((toolName) => [toolName, prepared.value.identity])
      ),
      abortSignal: ports.cancellation.abortSignal,
      prepareStep: async ({ stepNumber, messages: stepMessages, steps }) => {
        if (await ports.cancellation.isCancelled()) return { activeTools: [] };
        if (await ports.suspension?.isSuspended()) return { activeTools: [] };
        const activeTools = selectTaskActiveToolNames({
          availableToolNames,
          stepNumber,
          priorToolNames: steps.flatMap(stepToolNames),
          loadedToolNames: loadedToolNamesFromSteps(steps),
        });
        let compacted = stepMessages;
        try {
          compacted = await assembleStepContext({
            hooks: ports.assembleContextHooks,
            messages: stepMessages,
          });
        } catch (cause) {
          ports.logger.warn('context compaction failed (continuing uncompacted)', {
            runId,
            error: cause instanceof Error ? cause.message : 'unknown error',
          });
        }
        const pruned = prepareStepMessages<ModelMessage>(compacted);
        return {
          activeTools,
          ...(pruned !== stepMessages ? { messages: pruned } : {}),
        };
      },
      onStepEnd: async (step) => {
        const names = stepToolNames(step);
        if (names.length > 0) await options.onToolStepFinish?.(names);
      },
    });
  } catch (cause) {
    const cancelled = await checkCancellation(ports);
    if (cancelled) return ok(cancelled);
    return err({
      kind: 'model_stream_failed',
      message: cause instanceof Error ? cause.message : 'unknown error',
      cause,
    });
  }

  const postStreamCancellation = await checkCancellation(ports);
  if (postStreamCancellation) return ok(postStreamCancellation);
  if (streamResult.finishReason === 'error') {
    return err({
      kind: 'model_stream_failed',
      message: 'model stream finished with error',
    });
  }

  return finalizeAgentTurn({
    turn,
    ports,
    runId,
    modelId: prepared.value.modelId,
    stream: streamResult,
  });
}
