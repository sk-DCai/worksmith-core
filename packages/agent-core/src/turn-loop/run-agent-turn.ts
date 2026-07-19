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
import { finalizeAgentTurn, settleAgentTurnUsage } from './turn-finalization.js';
import { checkCancellation, errorMessage, formatZodError, stepToolNames } from './turn-helpers.js';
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
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    return err({
      kind: 'validation',
      message: 'maxSteps must be a positive safe integer',
    });
  }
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
            // Children never spawn grandchildren: subagent tooling stays
            // disabled below the top-level turn (fork-bomb guard, made explicit
            // here rather than relying on the options default).
            runTurn: (childInput, childPorts) =>
              runAgentTurn(childInput, childPorts, { now, enableSubagents: false }),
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
      maxSteps,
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
        // Fail-loud by design: a hook that violates the AssembleContextHooks
        // contract would corrupt the model context, so the throw is allowed to
        // fail the turn (surfacing as model_stream_failed) — but log first so
        // the failure is attributable to context assembly, not the model.
        let assembled: Awaited<ReturnType<typeof assembleStepContext>>;
        try {
          assembled = await assembleStepContext({
            hooks: ports.assembleContextHooks,
            messages: stepMessages,
          });
        } catch (cause) {
          ports.logger.error('context assembly failed; failing turn', {
            runId,
            stepNumber,
            error: errorMessage(cause),
          });
          throw cause;
        }
        const pruned = prepareStepMessages<ModelMessage>(assembled.messages);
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

  const completedStream = {
    turn,
    ports,
    runId,
    modelId: prepared.value.modelId,
    stream: streamResult,
  };
  await settleAgentTurnUsage(completedStream);

  const postStreamCancellation = await checkCancellation(ports);
  if (postStreamCancellation) return ok(postStreamCancellation);
  const suspension = await ports.suspension?.getSuspension();
  if (suspension) return finalizeAgentTurn({ ...completedStream, suspension });

  switch (streamResult.finishReason) {
    case 'stop':
      return finalizeAgentTurn(completedStream);
    case 'length':
      return err({
        kind: 'output_limit_exceeded',
        message: 'model output reached the configured token limit before completion',
      });
    case 'tool-calls':
      return err({
        kind: streamResult.steps.length >= maxSteps ? 'step_limit_exceeded' : 'model_stream_failed',
        message:
          streamResult.steps.length >= maxSteps
            ? `model requested more tool work after reaching the ${maxSteps}-step limit`
            : 'model stream ended with unresolved tool calls',
      });
    case 'error':
    case 'content-filter':
    case 'other':
      return err({
        kind: 'model_stream_failed',
        message: `model stream ended incompletely: ${streamResult.finishReason}`,
      });
  }
}
