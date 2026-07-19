// Provenance: ported from revsmith turn-loop/types.ts; Convex and org tenancy removed, employees renamed to agents, and AI SDK v7 callback names adopted.
import type { FinishReason, ModelMessage, ToolSet, UIMessage } from 'ai';
import { z } from 'zod';
import type { RuntimeIdentityContext } from '../agents/identity-context.js';
import type { ArtifactDraft } from '../artifact-promotion/artifact-draft.js';
import type { ArtifactPromotionPolicy } from '../artifact-promotion/artifact-promotion-policy.js';
import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import type { CostMeter } from '../cost/cost-meter.js';
import type {
  EvidenceCapturePort,
  EvidenceToolCallFinishEvent,
} from '../memory/evidence-capture.js';
import type {
  MemoryItem,
  MemoryItemDraft,
  MemorySearchParams,
} from '../memory/memory-store-port.js';
import type { MemoryScope } from '../memory/scope.js';
import type { ModelRoutingPolicy } from '../model-routing/select-model.js';
import type { TimelineProjection } from '../projection/timeline-projection.js';
import type { Result } from '../shared/result.js';
import type { AssembledPart, InboundAttachment } from './attachment-parts.js';

export type { CostMeter } from '../cost/cost-meter.js';
export type {
  EvidenceCaptureInput,
  EvidenceCapturePort,
  EvidenceToolCallFinishEvent,
} from '../memory/evidence-capture.js';

export const RunAgentTurnInputSchema = z
  .object({
    agentId: z.string().min(1),
    userId: z.string().min(1).optional(),
    conversationId: z.string().min(1),
    inputMessageId: z.string().min(1),
    prompt: z.string(),
    hasAttachments: z.boolean(),
    modelId: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    localFileWorkspaceGrantId: z.string().min(1).optional(),
    localFileNodeId: z.string().min(1).optional(),
    triggerType: z.string().min(1).optional(),
    triggerMetadata: z.unknown().optional(),
    agentRunId: z.string().min(1),
  })
  .strict();
export type RunAgentTurnInput = z.infer<typeof RunAgentTurnInputSchema>;

export interface RunAgentTurnSuccess {
  readonly cancelled: false;
  readonly suspended?: false;
  readonly projectedAssistantMessageIds: readonly string[];
  readonly stepCount: number;
}

export interface RunAgentTurnCancelled {
  readonly cancelled: true;
  readonly reason: string | null;
}

export interface SuspensionInfo {
  readonly kind: 'approval' | 'user_input';
  readonly toolName: string;
  readonly toolCallId: string;
}

export interface RunAgentTurnSuspended {
  readonly cancelled: false;
  readonly suspended: true;
  readonly suspension: SuspensionInfo;
  readonly projectedAssistantMessageIds: readonly string[];
  readonly stepCount: number;
}

export type RunAgentTurnResult =
  | RunAgentTurnSuccess
  | RunAgentTurnCancelled
  | RunAgentTurnSuspended;

export type RunAgentTurnErrorKind =
  | 'validation'
  | 'history_unavailable'
  | 'tool_registry_failed'
  | 'model_stream_failed'
  | 'output_limit_exceeded'
  | 'step_limit_exceeded'
  | 'projection_failed'
  | 'memory_failed';

export interface RunAgentTurnError {
  readonly kind: RunAgentTurnErrorKind;
  readonly message: string;
  readonly cause?: unknown;
}

export interface HistoryProvider {
  loadHistory(input: {
    readonly conversationId: string;
    readonly agentId: string;
  }): Promise<readonly ModelMessage[]>;
  loadInboundAttachments(input: {
    readonly messageId: string;
  }): Promise<readonly InboundAttachment[]>;
}

export interface ToolRegistry {
  buildTools(input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly taskId?: string;
    readonly projectId?: string;
    readonly localFileNodeId?: string;
    readonly localFileWorkspaceGrantId?: string;
  }): Promise<ToolSet>;
}

export interface StreamWriter {
  runAgentStream(input: AgentStreamInput): Promise<AgentStreamResult>;
}

export interface AgentStreamInput {
  readonly modelId: string;
  readonly instructions: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: ToolSet;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  readonly runtimeContext: RuntimeIdentityContext;
  readonly toolsContext: Readonly<Record<string, RuntimeIdentityContext>>;
  readonly abortSignal: AbortSignal;
  readonly prepareStep?: PrepareStepCallback;
  readonly onStepEnd?: OnStepEndCallback;
  readonly onToolCallFinish?: OnToolCallFinishCallback;
}

export interface StepSnapshot {
  readonly toolCalls?: readonly unknown[];
  readonly toolResults?: readonly unknown[];
  readonly [key: string]: unknown;
}

export type PrepareStepCallback = (info: {
  readonly stepNumber: number;
  readonly messages: readonly ModelMessage[];
  readonly steps: readonly StepSnapshot[];
}) => Promise<{
  readonly activeTools?: readonly string[];
  readonly messages?: readonly ModelMessage[];
}>;

export type OnStepEndCallback = (step: StepSnapshot) => Promise<void>;
export type OnToolCallFinishCallback = (event: EvidenceToolCallFinishEvent) => Promise<void>;

export interface AgentStreamResult {
  readonly uiMessages: readonly UIMessage[];
  readonly steps: readonly StepSnapshot[];
  readonly finishReason: FinishReason;
  readonly totalUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

export interface RuntimeMetadata {
  getRunId(): string;
}

export interface Cancellation {
  readonly abortSignal: AbortSignal;
  isCancelled(): Promise<boolean>;
  getReason(): Promise<string | null>;
}

export interface Suspension {
  isSuspended(): Promise<boolean>;
  getSuspension(): Promise<SuspensionInfo | null>;
}

export interface MemorySourceRef {
  readonly kind:
    | 'message'
    | 'tool_call'
    | 'result_ref'
    | 'artifact'
    | 'file_event'
    | 'command_run'
    | 'saas_object'
    | 'part';
  readonly id: string;
  readonly partId?: string | null;
}

export interface DurableMemorySnippet {
  readonly kind?: 'durable';
  readonly text: string;
  readonly score?: number;
}

export interface EvidenceMemorySnippet {
  readonly kind: 'evidence';
  readonly text: string;
  readonly title?: string;
  readonly score?: number;
  readonly evidenceKind?:
    | 'message'
    | 'tool_trace'
    | 'file_event'
    | 'artifact'
    | 'command_run'
    | 'saas_object';
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly externalIds?: readonly string[];
  readonly sourceRefs?: readonly MemorySourceRef[];
  readonly createdAt?: number;
  readonly conversationId?: string;
  readonly taskId?: string | null;
}

export type MemoryRecallSnippet = DurableMemorySnippet | EvidenceMemorySnippet;

export interface MemoryReadPort {
  recallDigest(input: {
    readonly scope: MemoryScope;
    readonly query: string;
    readonly limit: number;
    readonly conversationId?: string;
    readonly taskId?: string;
    readonly projectId?: string;
    readonly channel?: string;
  }): Promise<readonly MemoryRecallSnippet[]>;
  search(params: MemorySearchParams): Promise<readonly MemoryItem[]>;
}

export interface MemoryWritePort {
  upsert(input: {
    readonly draft: MemoryItemDraft;
  }): Promise<Result<void, { kind: 'memory_failed'; message: string }>>;
}

export interface SkillContextProvider {
  loadAvailableSkillsContext(input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly taskId?: string;
    readonly projectId?: string;
  }): Promise<string | null>;
}

export interface AgentProvider {
  loadAgentRuntimeConfig(input: { readonly agentId: string }): Promise<AgentRuntimeSnapshot>;
}

export interface AgentRuntimeSnapshot {
  readonly agentId: string;
  readonly displayName?: string;
  readonly defaultModelId?: string;
}

export interface DesignSystemProvider {
  loadDesignSystem(input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly taskId?: string;
    readonly projectId?: string;
  }): Promise<string | null>;
}

export interface ArtifactPromotionPort {
  readonly policy: ArtifactPromotionPolicy;
  promote(input: {
    readonly draft: ArtifactDraft;
    readonly agentId: string;
    readonly conversationId: string;
    readonly agentRunId: string;
  }): Promise<Result<void, { kind: 'projection_failed'; message: string }>>;
}

export interface Logger {
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface PromptBuilder {
  build(input: PromptBuilderInput): string | Promise<string>;
}

export interface PromptBuilderInput {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly projectId?: string;
  readonly userPrompt: string;
  readonly digestSnippets: readonly MemoryRecallSnippet[];
  readonly designSystem: string | null;
  readonly skillContextSection: string | null;
}

export interface RunAgentTurnPorts {
  readonly history: HistoryProvider;
  readonly toolRegistry: ToolRegistry;
  readonly timelineProjection: TimelineProjection;
  readonly streamWriter: StreamWriter;
  readonly runtimeMetadata: RuntimeMetadata;
  readonly modelRouting: ModelRoutingPolicy;
  readonly cancellation: Cancellation;
  readonly suspension?: Suspension;
  readonly memoryRead: MemoryReadPort;
  readonly memoryWrite: MemoryWritePort;
  readonly skillContext: SkillContextProvider;
  readonly agent: AgentProvider;
  readonly designSystem: DesignSystemProvider;
  readonly costMeter: CostMeter;
  readonly artifactPromotion: ArtifactPromotionPort;
  readonly evidenceCapture?: EvidenceCapturePort;
  readonly logger: Logger;
  readonly promptBuilder?: PromptBuilder;
  readonly assembleContextHooks?: AssembleContextHooks;
}

export type { AssembledPart, InboundAttachment };
