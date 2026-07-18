// Provenance: ported from revsmith turn-loop/subagent-runner.ts; neverthrow and harness imports replaced with local Result and capability-boundary types.
import { type ToolSet, tool, type UIMessage } from 'ai';
import { z } from 'zod';
import { spawnSubagent } from '../capability-boundary/spawn-subagent.js';
import {
  type SubagentResult,
  SubagentRunIdSchema,
  type SubagentRunner,
  type SubagentSpawnInput,
} from '../capability-boundary/subagent-contract.js';
import type { TimelineProjection } from '../projection/timeline-projection.js';
import { err, ok, type Result } from '../shared/result.js';
import type {
  RunAgentTurnError,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  RunAgentTurnResult,
  StreamWriter,
  ToolRegistry,
} from './types.js';

export const SPAWN_SUBAGENT_TOOL_NAME = 'spawn_subagent';
const DEFAULT_MAX_SUBAGENT_DEPTH = 1;

export interface CreateSubagentRunnerOptions {
  readonly parentPorts: RunAgentTurnPorts;
  readonly runTurn?: (
    input: RunAgentTurnInput,
    ports: RunAgentTurnPorts
  ) => Promise<Result<RunAgentTurnResult, RunAgentTurnError>>;
  readonly base: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly userId?: string;
    readonly modelId?: string;
    readonly projectId?: string;
  };
  readonly nextSubagentRunId?: () => string;
  readonly now?: () => number;
  readonly depth?: number;
  readonly maxDepth?: number;
}

function scopeToolRegistry(
  parent: ToolRegistry,
  allowedToolNames: readonly string[]
): ToolRegistry {
  const allowed = new Set(allowedToolNames);
  return {
    async buildTools(input) {
      const full = await parent.buildTools(input);
      return Object.fromEntries(
        Object.entries(full).filter(
          ([name]) => name !== SPAWN_SUBAGENT_TOOL_NAME && allowed.has(name)
        )
      ) as ToolSet;
    },
  };
}

function captureChildStream(
  parent: StreamWriter,
  capture: (messages: readonly UIMessage[]) => void
): StreamWriter {
  return {
    async runAgentStream(input) {
      const result = await parent.runAgentStream(input);
      capture(result.uiMessages);
      return result;
    },
  };
}

function isolatedProjection(): TimelineProjection {
  return {
    writeMessageTimeline: async () => ok(undefined),
    writeTaskOrProject: async () => ok(undefined),
    writeArtifactMetadata: async () => ok(undefined),
    writeResultRefMetadata: async () => ok(undefined),
    writeApprovalOrInterrupt: async () => ok(undefined),
    writeAuditEvent: async () => ok(undefined),
    writeDeliveryOutbox: async () => ok(undefined),
    writeMemoryMutation: async () => ok(undefined),
  };
}

function childSummary(messages: readonly UIMessage[], fallback: string): string {
  const text = messages
    .flatMap((message) => message.parts)
    .flatMap((part) => (part.type === 'text' ? [part.text.trim()] : []))
    .filter(Boolean)
    .join('\n');
  return (text || fallback).slice(0, 8_000);
}

function childResultRefIds(messages: readonly UIMessage[]): string[] {
  const ids = messages.flatMap((message) => collectResultRefIds(message.parts));
  return [...new Set(ids)].slice(0, 50);
}

function collectResultRefIds(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  if (Array.isArray(value)) return value.flatMap(collectResultRefIds);
  return Object.entries(value).flatMap(([key, child]) => {
    if (/^(?:result_?ref_?ids?|ref_?ids?)$/iu.test(key)) {
      if (typeof child === 'string') return [child];
      if (Array.isArray(child)) {
        return child.filter((item): item is string => typeof item === 'string');
      }
    }
    return collectResultRefIds(child);
  });
}

export function createSubagentRunner(options: CreateSubagentRunnerOptions): SubagentRunner {
  const now = options.now ?? Date.now;
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
  let sequence = 0;
  const nextRunId =
    options.nextSubagentRunId ??
    (() => {
      sequence += 1;
      return `${options.parentPorts.runtimeMetadata.getRunId()}:sub:${sequence}`;
    });

  return async (input: SubagentSpawnInput) => {
    const startedAt = now();
    const subagentRunId = SubagentRunIdSchema.parse(nextRunId());
    if (depth >= maxDepth) {
      return err({
        kind: 'tool_error',
        toolName: SPAWN_SUBAGENT_TOOL_NAME,
        code: 'max_depth_exceeded',
        message: `subagent spawn refused: max depth ${maxDepth} reached`,
      });
    }

    const childConversationId = `${options.base.conversationId}:sub:${subagentRunId}`;
    let childMessages: readonly UIMessage[] = [];
    const childPorts: RunAgentTurnPorts = {
      ...options.parentPorts,
      toolRegistry: scopeToolRegistry(options.parentPorts.toolRegistry, input.allowedToolNames),
      history: {
        loadHistory: async () =>
          input.relevantContext
            ? [{ role: 'user', content: `Relevant context:\n${input.relevantContext}` }]
            : [],
        loadInboundAttachments: async () => [],
      },
      timelineProjection: isolatedProjection(),
      streamWriter: captureChildStream(options.parentPorts.streamWriter, (messages) => {
        childMessages = [...messages];
      }),
      runtimeMetadata: { getRunId: () => subagentRunId },
    };
    const childInput: RunAgentTurnInput = {
      agentId: options.base.agentId,
      conversationId: childConversationId,
      inputMessageId: `${subagentRunId}:in`,
      prompt: input.instructions,
      hasAttachments: false,
      agentRunId: subagentRunId,
      triggerType: 'subagent',
      ...(options.base.userId ? { userId: options.base.userId } : {}),
      ...(options.base.projectId ? { projectId: options.base.projectId } : {}),
      ...(input.model?.modelId
        ? { modelId: input.model.modelId }
        : options.base.modelId
          ? { modelId: options.base.modelId }
          : {}),
    };
    if (!options.runTurn) {
      return err({
        kind: 'tool_error',
        toolName: SPAWN_SUBAGENT_TOOL_NAME,
        code: 'runner_unavailable',
        message: 'subagent runner is not connected to the parent turn loop',
      });
    }
    const result = await options.runTurn(childInput, childPorts);
    if (!result.ok) {
      return err({
        kind: 'tool_error',
        toolName: SPAWN_SUBAGENT_TOOL_NAME,
        code: result.error.kind,
        message: result.error.message,
      });
    }
    const cancelled = result.value.cancelled;
    const fallback = cancelled
      ? `Subagent cancelled${result.value.reason ? `: ${result.value.reason}` : ''}`
      : 'Subagent completed without a text summary.';
    const subagentResult: SubagentResult = {
      subagentRunId,
      summary: childSummary(childMessages, fallback),
      resultRefIds: [
        ...new Set([...input.inheritedRefIds, ...childResultRefIds(childMessages)]),
      ].slice(0, 50),
      durationMs: Math.max(0, Math.round(now() - startedAt)),
      terminated: cancelled,
    };
    return ok(subagentResult);
  };
}

export const SpawnSubagentToolInputSchema = z
  .object({
    instructions: z.string().min(1).max(8_000),
    relevantContext: z.string().max(20_000).optional(),
    expectedOutput: z.string().max(2_000).optional(),
    allowedToolNames: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,62}$/)).max(100),
    inheritedRefIds: z.array(z.string().min(1)).max(100).default([]),
  })
  .strict();
export type SpawnSubagentToolInput = z.infer<typeof SpawnSubagentToolInputSchema>;

export function createSpawnSubagentTool(options: {
  readonly runner: SubagentRunner;
  readonly parentAgentRunId: string;
}): ToolSet {
  return {
    [SPAWN_SUBAGENT_TOOL_NAME]: tool({
      description:
        'Spawn an isolated child agent for a self-contained subtask. The child sees only supplied instructions and curated context.',
      inputSchema: SpawnSubagentToolInputSchema,
      async execute(modelInput: SpawnSubagentToolInput) {
        const result = await spawnSubagent(
          {
            ...modelInput,
            parentAgentRunId: options.parentAgentRunId,
          },
          options.runner
        );
        return result.ok
          ? { ok: true as const, ...result.value }
          : { ok: false as const, error: result.error };
      },
    }),
  };
}
