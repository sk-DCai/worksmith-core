import type { ModelMessage, ToolSet, UserContent } from 'ai';

import { buildRuntimeIdentityContext } from '../agents/identity-context.js';
import {
  type EvidenceToolCallFinishEvent,
  projectToolFinishEvidence,
  projectUserMessageEvidence,
} from '../memory/evidence-capture.js';
import { assembleUserContent } from './attachment-parts.js';
import { createDefaultPromptBuilder } from './default-prompt-builder.js';
import { resolveTurnModelId } from './resolve-turn-model.js';
import {
  summarizeToolResultForEvidence,
  wrapToolsWithToolFinishCallback,
} from './tool-evidence-runtime.js';
import { errorMessage, safeCall } from './turn-helpers.js';
import type {
  Logger,
  MemoryRecallSnippet,
  PromptBuilder,
  PromptBuilderInput,
  RunAgentTurnInput,
  RunAgentTurnPorts,
} from './types.js';

const DEFAULT_PROMPT_BUILDER = createDefaultPromptBuilder();

export interface PreparedAgentTurn {
  readonly history: readonly ModelMessage[];
  readonly userContent: UserContent;
  readonly modelId: string;
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly identity: ReturnType<typeof buildRuntimeIdentityContext>;
}

export type PrepareAgentTurnError = {
  readonly kind: 'history_unavailable' | 'tool_registry_failed' | 'validation';
  readonly message: string;
  readonly cause?: unknown;
};

export async function prepareAgentTurn(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly digestLimit: number;
  readonly runId: string;
  readonly now: () => number;
  readonly extendTools?: (tools: ToolSet, modelId: string) => ToolSet;
}): Promise<
  | { readonly ok: true; readonly value: PreparedAgentTurn }
  | { readonly ok: false; readonly error: PrepareAgentTurnError }
> {
  const historyResult = await loadHistory(input.turn, input.ports);
  if (!historyResult.ok) return historyResult;

  const modelResult = await resolveModelHint(input.turn, input.ports);
  if (!modelResult.ok) return modelResult;

  const attachmentResult = await loadAttachments(input.turn, input.ports);
  if (!attachmentResult.ok) return attachmentResult;
  const modelId = resolveTurnModelId({
    routingPolicy: input.ports.modelRouting,
    hintedModelId: modelResult.value,
    attachments: attachmentResult.value,
  });
  const capabilities = input.ports.modelRouting.capabilitiesByModelId[modelId];
  if (!capabilities) {
    return {
      ok: false,
      error: {
        kind: 'validation',
        message: `Resolved model is missing capabilities: ${modelId}`,
      },
    };
  }
  const userContent = await assembleUserContent({
    text: input.turn.prompt,
    attachments: attachmentResult.value,
    capabilities,
    messageId: input.turn.inputMessageId,
  });
  const promptContext = await loadPromptContext({
    turn: input.turn,
    ports: input.ports,
    digestLimit: input.digestLimit,
  });
  const instructions = await resolvePrompt(input.ports.promptBuilder, {
    agentId: input.turn.agentId,
    conversationId: input.turn.conversationId,
    ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
    ...(input.turn.projectId ? { projectId: input.turn.projectId } : {}),
    userPrompt: input.turn.prompt,
    digestSnippets: promptContext.digestHits,
    designSystem: promptContext.designSystem,
    skillContextSection: promptContext.skillContextSection,
  });

  const toolsResult = await buildTools({
    turn: input.turn,
    ports: input.ports,
    modelId,
    runId: input.runId,
    now: input.now,
    ...(input.extendTools ? { extendTools: input.extendTools } : {}),
  });
  if (!toolsResult.ok) return toolsResult;

  return {
    ok: true,
    value: {
      history: historyResult.value,
      userContent,
      modelId,
      instructions,
      tools: toolsResult.value,
      identity: buildRuntimeIdentityContext({
        agentId: input.turn.agentId,
        userId: input.turn.userId ?? null,
        conversationId: input.turn.conversationId,
        taskId: input.turn.taskId ?? null,
      }),
    },
  };
}

export async function captureUserEvidence(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly now: number;
}): Promise<void> {
  await captureEvidence({
    port: input.ports.evidenceCapture,
    logger: input.ports.logger,
    runId: input.runId,
    evidence: projectUserMessageEvidence({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      messageId: input.turn.inputMessageId,
      prompt: input.turn.prompt,
      hasAttachments: input.turn.hasAttachments,
      createdAt: input.now,
    }),
  });
}

async function loadHistory(turn: RunAgentTurnInput, ports: RunAgentTurnPorts) {
  try {
    return {
      ok: true as const,
      value: await ports.history.loadHistory({
        conversationId: turn.conversationId,
        agentId: turn.agentId,
      }),
    };
  } catch (cause) {
    return {
      ok: false as const,
      error: {
        kind: 'history_unavailable' as const,
        message: errorMessage(cause),
        cause,
      },
    };
  }
}

async function resolveModelHint(turn: RunAgentTurnInput, ports: RunAgentTurnPorts) {
  if (turn.modelId) return { ok: true as const, value: turn.modelId };
  try {
    const agent = await ports.agent.loadAgentRuntimeConfig({ agentId: turn.agentId });
    if (agent.defaultModelId) {
      return { ok: true as const, value: agent.defaultModelId };
    }
    return {
      ok: false as const,
      error: {
        kind: 'validation' as const,
        message: 'No modelId supplied and agent has no defaultModelId',
      },
    };
  } catch (cause) {
    return {
      ok: false as const,
      error: {
        kind: 'validation' as const,
        message: `Agent provider failed: ${errorMessage(cause)}`,
        cause,
      },
    };
  }
}

async function loadAttachments(turn: RunAgentTurnInput, ports: RunAgentTurnPorts) {
  if (!turn.hasAttachments) return { ok: true as const, value: [] };
  try {
    return {
      ok: true as const,
      value: await ports.history.loadInboundAttachments({
        messageId: turn.inputMessageId,
      }),
    };
  } catch (cause) {
    return {
      ok: false as const,
      error: {
        kind: 'history_unavailable' as const,
        message: `Attachment load failed: ${errorMessage(cause)}`,
        cause,
      },
    };
  }
}

async function loadPromptContext(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly digestLimit: number;
}): Promise<{
  readonly skillContextSection: string | null;
  readonly designSystem: string | null;
  readonly digestHits: readonly MemoryRecallSnippet[];
}> {
  const { turn, ports } = input;
  const shared = {
    agentId: turn.agentId,
    conversationId: turn.conversationId,
    ...(turn.taskId ? { taskId: turn.taskId } : {}),
    ...(turn.projectId ? { projectId: turn.projectId } : {}),
  };
  const [skillContextSection, designSystem, digestHits] = await Promise.all([
    safeCall(ports.logger, 'skillContext.loadAvailableSkillsContext', () =>
      ports.skillContext.loadAvailableSkillsContext(shared)
    ),
    safeCall(ports.logger, 'designSystem.loadDesignSystem', () =>
      ports.designSystem.loadDesignSystem(shared)
    ),
    safeCall(ports.logger, 'memoryRead.recallDigest', () =>
      ports.memoryRead.recallDigest({
        scope: { kind: 'agent', agentId: turn.agentId },
        query: turn.prompt,
        limit: input.digestLimit,
        conversationId: turn.conversationId,
        ...(turn.taskId ? { taskId: turn.taskId } : {}),
        ...(turn.projectId ? { projectId: turn.projectId } : {}),
      })
    ),
  ]);
  return {
    skillContextSection: skillContextSection ?? null,
    designSystem: designSystem ?? null,
    digestHits: digestHits ?? [],
  };
}

async function buildTools(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly modelId: string;
  readonly runId: string;
  readonly now: () => number;
  readonly extendTools?: (tools: ToolSet, modelId: string) => ToolSet;
}): Promise<
  | { readonly ok: true; readonly value: ToolSet }
  | { readonly ok: false; readonly error: PrepareAgentTurnError }
> {
  try {
    const registeredTools = await input.ports.toolRegistry.buildTools({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      ...(input.turn.projectId ? { projectId: input.turn.projectId } : {}),
      ...(input.turn.localFileNodeId ? { localFileNodeId: input.turn.localFileNodeId } : {}),
      ...(input.turn.localFileWorkspaceGrantId
        ? { localFileWorkspaceGrantId: input.turn.localFileWorkspaceGrantId }
        : {}),
    });
    const tools = input.extendTools
      ? input.extendTools(registeredTools, input.modelId)
      : registeredTools;
    const callback = createToolFinishCallback({
      turn: input.turn,
      ports: input.ports,
      tools,
      runId: input.runId,
      now: input.now,
    });
    return {
      ok: true,
      value: callback
        ? wrapToolsWithToolFinishCallback(tools, callback, input.now, input.ports.logger)
        : tools,
    };
  } catch (cause) {
    return {
      ok: false,
      error: {
        kind: 'tool_registry_failed',
        message: errorMessage(cause),
        cause,
      },
    };
  }
}

function createToolFinishCallback(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly tools: ToolSet;
  readonly runId: string;
  readonly now: () => number;
}): ((event: EvidenceToolCallFinishEvent) => Promise<void>) | undefined {
  if (!input.ports.evidenceCapture) return undefined;
  const captured = new Set<string>();
  return async (event) => {
    if (!event.success) return;
    const key = `${input.runId}:${event.toolCall.toolCallId}`;
    if (captured.has(key)) return;
    captured.add(key);
    const summary = summarizeToolResultForEvidence({
      tool: input.tools[event.toolCall.toolName],
      event,
      logger: input.ports.logger,
      runId: input.runId,
    });
    const evidence = projectToolFinishEvidence({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      agentRunId: input.runId,
      event,
      ...(summary ? { summary } : {}),
      createdAt: input.now(),
    });
    if (evidence) {
      await captureEvidence({
        port: input.ports.evidenceCapture,
        logger: input.ports.logger,
        runId: input.runId,
        evidence,
      });
    }
  };
}

async function captureEvidence(input: {
  readonly port: RunAgentTurnPorts['evidenceCapture'];
  readonly logger: Logger;
  readonly runId: string;
  readonly evidence: Parameters<NonNullable<RunAgentTurnPorts['evidenceCapture']>['upsert']>[0];
}): Promise<void> {
  if (!input.port) return;
  try {
    const result = await input.port.upsert(input.evidence);
    if (!result.ok) {
      input.logger.warn('evidenceCapture.upsert returned err', {
        runId: input.runId,
        sourceKey: input.evidence.sourceKey,
        error: result.error.message,
      });
    }
  } catch (cause) {
    input.logger.warn('evidenceCapture.upsert threw', {
      runId: input.runId,
      sourceKey: input.evidence.sourceKey,
      error: errorMessage(cause),
    });
  }
}

async function resolvePrompt(
  builder: PromptBuilder | undefined,
  promptInput: PromptBuilderInput
): Promise<string> {
  return Promise.resolve((builder ?? DEFAULT_PROMPT_BUILDER).build(promptInput));
}
