// Provenance: ported from revsmith turn-loop/types.ts; Convex and org tenancy removed, employees renamed to agents, and AI SDK v7 callback names adopted.

import {
  type LoadedSkillContext,
  type ProviderDescriptor,
  type RunUsageTokens,
  TRANSCRIPT_LIMITS,
} from '@worksmith/protocol';
import type { FinishReason, ModelMessage, ToolSet, UIMessage, UIMessageChunk } from 'ai';
import { z } from 'zod';
import type { RuntimeIdentityContext } from '../agents/identity-context.js';
import type { ArtifactDraft } from '../artifact-promotion/artifact-draft.js';
import type { ArtifactPromotionPolicy } from '../artifact-promotion/artifact-promotion-policy.js';
import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import type { CostMeter } from '../cost/cost-meter.js';
import type { EvidenceCapturePort } from '../memory/evidence-capture.js';
import type { ModelRoutingPolicy } from '../model-routing/select-model.js';
import type { TimelineProjection } from '../projection/timeline-projection.js';
import type { TranscriptProjectionPort } from '../projection/transcript-projection.js';
import type { TranscriptSummaryPort } from '../projection/transcript-summary-port.js';
import type { Result } from '../shared/result.js';
import type { AssembledPart, InboundAttachment } from './attachment-parts.js';
import type { CapabilityEpoch } from './capability-epoch.js';
import type { HistorySummarizerPort } from './history-summarizer.js';
import type { MemoryReadPort, MemoryRecallSnippet, MemoryWritePort } from './memory-ports.js';

export type { ProviderDescriptor } from '@worksmith/protocol';
export type { CostMeter } from '../cost/cost-meter.js';
export type {
  EvidenceCaptureInput,
  EvidenceCapturePort,
  EvidenceToolCallFinishEvent,
} from '../memory/evidence-capture.js';
export type { MemoryWriteRedaction } from '../memory/write-authority.js';

export const RunAgentTurnInputSchema = z
  .object({
    agentId: z.string().min(1),
    userId: z.string().min(1).optional(),
    conversationId: z.string().min(1),
    inputMessageId: z.string().min(1),
    prompt: z.string(),
    hasAttachments: z.boolean(),
    attachmentIds: z
      .array(z.string().min(1))
      .max(TRANSCRIPT_LIMITS.attachmentsPerMessage)
      .optional(),
    modelId: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    localFileWorkspaceGrantId: z.string().min(1).optional(),
    localFileNodeId: z.string().min(1).optional(),
    triggerType: z.string().min(1).optional(),
    triggerMetadata: z.unknown().optional(),
    agentRunId: z.string().min(1),
    /** Trusted runtime ceiling; public start input cannot set this. */
    maxSteps: z.number().int().min(1).max(120).optional(),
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
  readonly kind: 'approval' | 'user_input' | 'ambiguous_effect';
  readonly toolName: string;
  readonly toolCallId: string;
  readonly approvalId?: string;
}

export interface ApprovalResolution {
  readonly resolutionId: string;
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly approved: boolean;
  readonly reason?: string;
}

export interface ApprovalResolutionPort {
  /** Returns untrusted adapter data; the coordinator validates it independently. */
  getResolution(input: {
    readonly runId: string;
    readonly approvalId: string;
    readonly toolCallId: string;
  }): Promise<unknown | null>;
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
  | 'tool_lifecycle_failed'
  | 'model_outcome_unknown'
  | 'model_stream_failed'
  | 'tool_calls_unresolved'
  | 'tool_failures_exceeded'
  | 'content_filtered'
  | 'output_limit_exceeded'
  | 'step_limit_exceeded'
  | 'projection_failed'
  | 'memory_failed'
  // W0b guards (§7 item 11): the two runaway shapes a step ceiling alone never
  // catches — a model that answers with nothing, and one that answers with the
  // same thing — each terminalized under its OWN kind so the run records which
  // guard stopped it rather than a generic stream failure.
  | 'empty_responses_exceeded'
  | 'repetition_detected'
  // W0b checkpoint (b) (§7 item 6): the attempt-boundary ledger refused the
  // NEXT dispatch of a run that was already admitted. Three kinds rather than
  // one because the three refusals have three different remedies — wait for the
  // window or raise the ceiling, resume the workspace, or price the model — and
  // a run that ends with the generic stream failure tells the user none of them.
  | 'spend_ceiling_reached'
  | 'workspace_suspended'
  | 'model_unpriced';

export interface RunAgentTurnError {
  readonly kind: RunAgentTurnErrorKind;
  readonly message: string;
  readonly correlationId?: string;
}

export interface HistoryProvider {
  /**
   * The prior conversation this turn continues, oldest first, EXCLUDING the
   * turn being prepared — `runAgentTurn` appends the current user message
   * itself.
   *
   * `conversationId` names the conversation; `taskId` is the durable row the
   * transcript actually hangs off (a Worksmith conversation is a task, and the
   * conversation id is derived from it), and `agentRunId` identifies the
   * in-flight run so an adapter can exclude the turn already recorded for it.
   * Both come from the same trusted admission snapshot as `conversationId`.
   */
  loadHistory(input: {
    readonly conversationId: string;
    readonly agentId: string;
    readonly taskId?: string;
    readonly agentRunId: string;
  }): Promise<readonly ModelMessage[]>;
  loadInboundAttachments(input: {
    readonly messageId: string;
    readonly attachmentIds?: readonly string[];
    readonly runtimeRunId: string;
    readonly taskId?: string;
    readonly agentId: string;
  }): Promise<readonly InboundAttachment[]>;
}

export interface ToolRegistry {
  buildTools(input: {
    readonly agentId: string;
    readonly conversationId: string;
    /**
     * The runtime run these tools are being built for. Optional so a registry
     * that does not care (and every caller written before it existed) is
     * unchanged; supplied so a registry can apply per-RUN scoping — the desk's
     * per-chat folder scope narrows the grants its fs tools resolve against,
     * and without the run identity there is nothing to key that on.
     */
    readonly runId?: string;
    readonly taskId?: string;
    readonly projectId?: string;
    readonly localFileNodeId?: string;
    readonly localFileWorkspaceGrantId?: string;
  }): Promise<ToolSet>;
}

export interface ProviderDescriptorPort {
  describe(input: { readonly agentId: string; readonly modelId: string }): Promise<unknown>;
}

/**
 * Why the outer loop is asking about a source. ONE value today, and the enum
 * exists so a second one has to be added on purpose: `quota_exhausted` and
 * `auth` also render a source unusable, but the W4 acceptance item is about a
 * 429 and widening a freeze is how a transient limit becomes an outage.
 */
export type SourceDispatchFailureReason = 'rate_limit';

/** One (provider, model) pair this step has already dispatched against. */
export interface ProviderDispatchRef {
  readonly providerId: string;
  readonly modelId: string;
}

/**
 * What the outer loop tells the source layer about a dispatch that failed
 * (implementation plan §3.2-4: "429 → persist reset, freeze source, re-probe").
 *
 * `certainty` and `billingStatus` are W0b's own vocabulary, passed through
 * UNCHANGED. The source layer narrows them (`fallbackIsLegal` in
 * `@worksmith/inference` admits `pre_acceptance`, plus `provider_idempotent`
 * for an idempotent target); nothing anywhere may widen them.
 */
export interface SourceDispatchFailure {
  readonly runId: string;
  readonly agentId: string;
  /** The durable attempt that failed — the row carrying the rate-limit headers. */
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly stepIndex: number;
  readonly generation: number;
  /** The descriptor this dispatch actually used, fallback rungs included. */
  readonly provider: ProviderDescriptor;
  readonly reason: SourceDispatchFailureReason;
  readonly certainty: ModelDispatchCertainty;
  readonly billingStatus: ModelAttemptBilling['status'];
  /** Every pair already dispatched for THIS step, so a chain never revisits one. */
  readonly attempted: readonly ProviderDispatchRef[];
}

/**
 * Why a frozen source was not given a fallback. A closed set: the durable record
 * and the UI must be able to say which of these happened without carrying
 * provider prose.
 */
export type SourceFallbackRefusal =
  | 'certainty_not_admitted'
  | 'no_chain_declared'
  | 'chain_exhausted'
  | 'target_frozen'
  | 'target_ineligible'
  | 'target_not_dispatchable'
  /**
   * The rung is outside the set THIS run attested at its open (W4 §3.2-3) — a
   * policy edited while the run was live. Its own word rather than
   * `target_not_dispatchable`, because the remedy is different in kind: the
   * source is perfectly dispatchable and will serve the next run; it is this
   * run's reach that was fixed before the edit existed.
   */
  | 'target_not_attested';

/** The rung the next dispatch takes. Its descriptor is the fallback source's. */
export interface SourceFallbackTarget {
  readonly sourceId: string;
  readonly provider: ProviderDescriptor;
}

/**
 * What the source layer did about it.
 *
 * `frozen` and `fallback` BOTH report the freeze, because the freeze happens
 * either way: a source that answered 429 is unusable whether or not anywhere
 * else can take the work. `not_source_backed` is the honest answer for a
 * dispatch whose provider is not an adopted source row (a bare descriptor, a
 * hermetic double), and it is why the turn loop's behaviour is unchanged for
 * every composition that has no source model at all.
 */
export type SourceFailoverOutcome =
  | { readonly kind: 'not_source_backed' }
  | {
      readonly kind: 'frozen';
      readonly sourceId: string;
      readonly cooldownUntil: string | null;
      readonly refusedBecause: SourceFallbackRefusal;
    }
  | {
      readonly kind: 'fallback';
      readonly sourceId: string;
      readonly cooldownUntil: string | null;
      readonly target: SourceFallbackTarget;
    };

/**
 * The app-side source layer, seen from the turn loop (plan §7 W4 acceptance 3).
 *
 * It lives behind a port for the same reason the spend checkpoint does:
 * `agent-core` may import `@worksmith/protocol` and nothing else (the
 * `package-dag-agent-core` cruise rule), so the cooldown machine
 * (`@worksmith/inference`) and the source rows (`@worksmith/db`) are both out of
 * reach here. The loop decides WHEN to ask, using W0b's recovery vocabulary; the
 * implementation decides WHETHER a fallback is legal and WHERE it goes.
 */
export interface SourceFailoverPort {
  onRateLimitedDispatch(failure: SourceDispatchFailure): Promise<SourceFailoverOutcome>;
}

/** Executes exactly one provider generation (and that generation's tool batch). */
export interface ModelStepRunner {
  runModelStep(input: ModelStepInput): Promise<ModelStepResult>;
}

/**
 * What the step runner hands `resolveModel` at each dispatch. `conversationId`
 * rides along for a transport that routes by conversation — the ChatGPT seat's
 * `session_id` — and is absent for a run outside one.
 */
export interface ModelResolutionRequest {
  readonly descriptor: ProviderDescriptor;
  readonly abortSignal: AbortSignal;
  readonly attempt: {
    readonly runId: string;
    readonly attemptId: string;
    readonly stepIndex: number;
  };
  readonly conversationId?: string | undefined;
}

export interface ModelStepInput {
  /** Completed/suspended snapshots used by the durable tool-failure guard. */
  readonly priorSteps?: readonly StepSnapshot[];
  /** Model-step budget, independent of the durable attempt coordinate. */
  readonly maxSteps?: number;
  readonly runId: string;
  readonly generation: number;
  readonly stepIndex: number;
  readonly attemptId: string;
  readonly provider: ProviderDescriptor;
  readonly instructions: string;
  readonly instructionFragments?: readonly InstructionFragmentHash[];
  readonly toolDefinitionHash?: string;
  readonly observeUsage?: (observation: ModelUsageObservation) => Promise<void>;
  readonly messages: readonly ModelMessage[];
  readonly tools: ToolSet;
  readonly activeTools: readonly string[];
  readonly maxOutputTokens: number;
  readonly runtimeContext: RuntimeIdentityContext;
  readonly toolsContext: Readonly<Record<string, RuntimeIdentityContext>>;
  readonly abortSignal: AbortSignal;
  readonly persistChunk?: (chunk: UIMessageChunk) => Promise<void>;
  /**
   * The suspended assistant UI message this dispatch CONTINUES. Set only when
   * the checkpoint resumes a resolved tool approval: the SDK's UI stream then
   * emits the executed call's output against a message whose tool part exists
   * only in this prior state — without the seed the stream reader fails with
   * "No tool invocation found" and the approved effect's result never lands.
   */
  readonly resumeUiMessage?: UIMessage;
  /**
   * Whether the durable UI stream still carries the suspended message's open
   * lifecycle. A provider retry increments the stream generation and resets
   * that lifecycle even though the SDK collector must keep the same message
   * seed. Keeping these concerns separate prevents a reset generation from
   * suppressing its required start/start-step prefix.
   */
  readonly resumeStreamMode?: 'continue' | 'reset';
}

export interface StepSnapshot {
  readonly toolCalls?: readonly unknown[];
  readonly toolResults?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface ModelStepResult {
  /** SDK approval replay only; no provider generation was dispatched. */
  readonly approvalReplay?: boolean;
  readonly uiMessages: readonly UIMessage[];
  /**
   * Private collector state used only to continue a suspended approval. Unlike
   * `uiMessages`, this retains exact tool arguments and must never be projected
   * to the renderer or a public stream.
   */
  readonly privateUiMessage?: UIMessage;
  readonly responseMessages: readonly ModelMessage[];
  readonly step: StepSnapshot;
  readonly finishReason: FinishReason;
  /** Typed adapter signal; never inferred from model-authored lifecycle-looking text. */
  readonly suspension?: SuspensionInfo;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

export type ModelDispatchCertainty =
  | 'pre_acceptance'
  | 'provider_idempotent'
  | 'reconciled'
  | 'accepted'
  | 'partial'
  | 'unknown';

export interface ModelDispatchRecord {
  readonly stage: 'dispatched';
  readonly certainty: 'unknown' | 'provider_idempotent' | 'reconciled';
}

export type ModelAttemptBilling =
  | { readonly status: 'reported'; readonly usage: NonNullable<ModelStepResult['usage']> }
  | { readonly status: 'estimated'; readonly usage: NonNullable<ModelStepResult['usage']> }
  | { readonly status: 'unknown_after_interrupt' }
  | { readonly status: 'none' };

export interface TurnExecutionResult {
  readonly uiMessages: readonly UIMessage[];
  readonly steps: readonly StepSnapshot[];
  readonly finishReason: FinishReason;
}

export interface TurnCheckpoint {
  readonly runId: string;
  readonly inputMessageId: string;
  readonly revision: number;
  readonly generation: number;
  readonly stepIndex: number;
  readonly inputHash: string;
  readonly provider: ProviderDescriptor;
  readonly instructions: string;
  readonly instructionFragments?: readonly InstructionFragmentHash[];
  readonly runtimeContext: RuntimeIdentityContext;
  readonly toolDefinitionHash: string;
  readonly maxOutputTokens: number;
  readonly maxSteps: number;
  readonly messages: readonly ModelMessage[];
  readonly activeTools: readonly string[];
  readonly steps: readonly StepSnapshot[];
  readonly uiMessages: readonly UIMessage[];
  /** Private approval-resume seed; never part of TurnExecutionResult. */
  readonly privateUiMessage?: UIMessage;
  readonly terminalFinishReason?: FinishReason;
  readonly terminalError?: RunAgentTurnError;
  readonly terminalSuspension?: SuspensionInfo;
  /**
   * The capability surface this turn ran under (plan §3.2-5, RFC C-38).
   *
   * ON THE CHECKPOINT so that seam 2 stamps the SAME value seam 3 did. Both
   * write one assistant message under one append key and the first to land wins
   * the body (C-15's DO NOTHING), so an epoch the turn loop held and settlement
   * did not would make the stored stamp depend on which writer raced ahead.
   * Settlement has no tools, no roster and no prompt — it has the checkpoint —
   * so the checkpoint is where the answer has to live.
   *
   * NOT part of `inputHash`: the hash fences a RESUME against a changed
   * question, and the epoch is an observation about the turn rather than an
   * input to it. Absent on a checkpoint written before the epoch existed, which
   * a resumed run must tolerate rather than refuse.
   */
  readonly capabilityEpoch?: CapabilityEpoch;
}

export interface ModelAttempt {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly generation: number;
}

/**
 * §3.2-7's two recovery codes. The values live in `crash-repair.ts`; the type is
 * here because {@link RunResumeState} carries it across the port boundary and
 * the contract types may not depend on the module that implements them.
 */
export type CrashRepairCode = 'TOOL_NOT_STARTED' | 'TOOL_OUTCOME_UNKNOWN';

/** One interrupted tool call, classified. See `crash-repair.ts`. */
export interface ToolCallRepair {
  readonly code: CrashRepairCode;
  readonly toolCallId: string;
  readonly toolName: string;
  /** W0b's certainty axis, unwidened. */
  readonly certainty: ModelDispatchCertainty;
  /** Always false for `TOOL_OUTCOME_UNKNOWN`. */
  readonly retryable: boolean;
  readonly guidance: string;
}

export interface RunResumeState {
  readonly checkpoint: TurnCheckpoint | null;
  readonly outcomeUnknownAttemptIds: readonly string[];
  /**
   * §3.2-7: tool calls this resume repaired, when the crash left any open.
   *
   * The repair is already IN `checkpoint` — the adapter writes the repaired
   * revision before returning, so the model's context carries the guidance
   * whether or not anybody reads this. It is reported separately because the
   * classification (which tool, and whether its outcome is unknown) is what the
   * run's error surface needs and the message text cannot be re-derived from.
   */
  readonly toolRepairs?: readonly ToolCallRepair[];
}

export interface TurnDurabilityPort {
  /** Recovers attempts; unsafe outcomes block without advancing the checkpoint generation. */
  resumeRun(runId: string): Promise<RunResumeState>;
  saveInitialCheckpoint(checkpoint: TurnCheckpoint): Promise<void>;
  beginModelAttempt(input: {
    readonly runId: string;
    readonly generation: number;
    readonly stepIndex: number;
    readonly inputHash: string;
    /**
     * The descriptor this attempt will dispatch against, when it is NOT the
     * checkpoint's own — the one case being a W4 source fallback, where the rung
     * changes but the checkpoint may not (the durability adapter validates the
     * retry checkpoint by hash, so it has to stay byte-identical).
     *
     * Optional, and absent means "the checkpoint's provider", so every existing
     * caller and adapter is unchanged. Supplied, it is what makes a fallback
     * dispatch a durable attempt ON THE FALLBACK SOURCE rather than a row that
     * bills the source that refused the work.
     */
    readonly provider?: ProviderDescriptor;
  }): Promise<ModelAttempt>;
  /** Durable provider-boundary marker. Adapter injects lease/fence/time metadata. */
  recordModelDispatch(attemptId: string, dispatch: ModelDispatchRecord): Promise<void>;
  observeModelUsage?(attemptId: string, observation: ModelUsageObservation): Promise<void>;
  /** One transaction: attempt output + billing + next immutable checkpoint. */
  commitModelAttempt(input: {
    readonly attemptId: string;
    readonly result: ModelStepResult;
    readonly billing: ModelAttemptBilling;
    readonly nextCheckpoint: TurnCheckpoint;
  }): Promise<void>;
  interruptModelAttempt(input: {
    readonly attemptId: string;
    readonly reason: string;
    readonly certainty: ModelDispatchCertainty;
    readonly billing: ModelAttemptBilling;
  }): Promise<void>;
  /** One transaction: interrupt an incomplete attempt and terminalize its run as failed. */
  failModelAttemptAndRun(input: {
    readonly attemptId: string;
    readonly reason: string;
    readonly certainty: ModelDispatchCertainty;
    readonly billing: ModelAttemptBilling;
    readonly error: RunAgentTurnError;
  }): Promise<void>;
  /** One transaction: checkpoint generation advance plus reset event append. */
  advanceGenerationAndReset(input: {
    readonly checkpoint: TurnCheckpoint;
    readonly reason: 'interrupted_generation' | 'retry';
  }): Promise<TurnCheckpoint>;
  /** One transaction: deduped approval response + model message + resumed checkpoint. */
  applyApprovalResolution(input: {
    readonly checkpoint: TurnCheckpoint;
    readonly resolutionId: string;
    readonly responseMessage: ModelMessage;
    readonly responseChunk: UIMessageChunk;
    readonly nextCheckpoint: TurnCheckpoint;
  }): Promise<TurnCheckpoint>;
  /** Receives chunks already normalized into one run-level AI message lifecycle. */
  writeChunk?(input: {
    readonly runId: string;
    readonly generation: number;
    readonly attemptId: string;
    readonly chunk: UIMessageChunk;
  }): Promise<void>;
}

export interface ToolOperation {
  readonly operationId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Canonical input SHA-256 as exactly 64 lowercase hexadecimal characters. */
  readonly inputHash: string;
  readonly input: unknown;
}

export type CachedToolResult =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'async_iterable'; readonly items: readonly unknown[] };

export interface ToolEffectExecutionContext {
  readonly providerIdempotencyKey: string;
}

export type ToolReservation =
  | { readonly kind: 'execute'; readonly executionContext?: ToolEffectExecutionContext }
  | { readonly kind: 'cached'; readonly result: CachedToolResult }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | { readonly kind: 'interrupted'; readonly reason: string };

export interface ToolLifecyclePort {
  /** Permission decision and durable effect reservation happen here. */
  beforeExecute(operation: ToolOperation): Promise<ToolReservation>;
  /** Durable result, footprint, and audit/evidence-source row happen here. */
  afterExecute(input: {
    readonly operation: ToolOperation;
    readonly result: CachedToolResult;
  }): Promise<void>;
  /** Returns ambiguous when an external effect cannot safely be reconciled. */
  onError(input: {
    readonly operation: ToolOperation;
    readonly error: unknown;
  }): Promise<'failed' | 'ambiguous'>;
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

export interface SkillContextProvider {
  loadAvailableSkillsContext(input: {
    /** Actual registered tool implementations, not grants or catalogue claims. */
    readonly inventory?: {
      readonly tools: readonly string[];
      readonly capabilities: readonly string[];
    };
    readonly agentId: string;
    readonly conversationId: string;
    readonly taskId?: string;
    readonly projectId?: string;
  }): Promise<string | LoadedSkillContext | null>;
}

export interface AgentProvider {
  loadAgentRuntimeConfig(input: { readonly agentId: string }): Promise<AgentRuntimeSnapshot>;
}

export interface AgentRuntimeSnapshot {
  readonly agentId: string;
  readonly displayName?: string;
  readonly defaultModelId?: string;
  /**
   * The agent's configured instructions — the durable `agents.persona` column
   * that `Agent → Configure` presents as "the instructions it follows". Absent
   * when the agent has none; the prompt then carries no persona section.
   */
  readonly persona?: string;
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
  /**
   * Promotes the files this run demonstrably produced, once per finalized turn.
   *
   * `promote` alone was unreachable. Its only caller scans assistant text for
   * `<artifact …>` blocks, a shape no Worksmith prompt asks any model to emit,
   * and the block body is discarded before the draft is built — so the one path
   * into the durable `artifacts` tables started from content that has no file,
   * no size on disk and no hash. This seam starts from the run's own record of
   * what it wrote instead, which is the only source that knows a real run
   * produced a real file.
   *
   * Best-effort by contract: an implementation returns the err arm, and never
   * throws, so a failed promotion costs the record rather than the run.
   */
  promoteRunOutputs(input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly agentRunId: string;
    readonly taskId?: string;
    /**
     * Assistant-visible closing prose for this turn. Production uses it as the
     * explicit deliverable signal; omitted only by legacy/test callers that
     * intentionally exercise the footprint-only fallback.
     */
    readonly userFacingText?: string;
  }): Promise<Result<ArtifactPromotionSummary, { kind: 'projection_failed'; message: string }>>;
}

/** What one pass of {@link ArtifactPromotionPort.promoteRunOutputs} settled. */
export interface ArtifactPromotionSummary {
  /** Outputs recorded as a new artifact version. */
  readonly promoted: number;
  /** Outputs already promoted at exactly these bytes, so nothing was written. */
  readonly unchanged: number;
  /** Outputs the pass declined to promote, each for a named reason. */
  readonly skipped: number;
}

export interface Logger {
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface PromptBuilder {
  build(input: PromptBuilderInput): string | Promise<string>;
  /** Optional provenance from the same render; custom string-only builders remain opaque. */
  buildWithFragments?(input: PromptBuilderInput): BuiltPrompt | Promise<BuiltPrompt>;
}

export interface InstructionFragmentHash {
  readonly name: string;
  readonly hash: string;
}

/** Private, content-free measurements at the SDK provider boundary. */
export type ModelUsageObservation =
  | {
      readonly phase: 'dispatch';
      readonly startedAt: string;
      readonly fragments: readonly InstructionFragmentHash[];
      readonly historyHashes: readonly string[];
      readonly historyPrefixHash: string;
      readonly toolDefinitionHash?: string;
    }
  | {
      readonly phase: 'finish';
      readonly finishedAt: string;
      readonly tokens: RunUsageTokens;
      readonly usageReported: boolean;
      readonly responseSucceeded: boolean;
    };

export interface BuiltPrompt {
  readonly instructions: string;
  readonly fragments: readonly { readonly name: string; readonly text: string }[];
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
  readonly verifiedSkillContext?: LoadedSkillContext | null;
  /** The running agent's configured instructions, or null when it has none. */
  readonly agentPersona: string | null;
  /**
   * The host clock at the moment this turn was prepared, and the IANA zone to
   * state it in. Both are resolved once by `turn-preparation.ts` and passed in
   * rather than read here, so a built prompt stays a pure function of its
   * inputs — and so the only clock in the turn is the one the loop already
   * injects.
   */
  readonly nowMs: number;
  readonly timeZone: string;
}

export interface RunAgentTurnPorts {
  readonly history: HistoryProvider;
  readonly toolRegistry: ToolRegistry;
  readonly timelineProjection: TimelineProjection;
  /**
   * Seam 3 of the W1a dual write (transcript RFC C-33) — the runtime's own
   * record, written whether or not a view existed. OPTIONAL because the turn
   * loop must keep running for every composition that predates the transcript
   * (hermetic smoke, subagents, the many test doubles); production names it, and
   * the port manifest maps over `Required<…>` so an absent one is a decision
   * somebody has to write down rather than an omission.
   */
  readonly transcriptProjection?: TranscriptProjectionPort;
  /**
   * Compaction's durable side (RFC C-37): summaries are their own table, keyed
   * per `(source, model)`. OPTIONAL for the same reason `transcriptProjection`
   * is — every composition that predates the transcript must keep running — and
   * absent means "compact without a durable cache", never "do not compact".
   */
  readonly transcriptSummaries?: TranscriptSummaryPort;
  /**
   * The auxiliary summarization dispatch (plan §3.2-6c). OPTIONAL and absent by
   * default: without it compaction still runs its model-free pass, which is the
   * whole remedy for most transcripts, and never calls a model.
   */
  readonly historySummarizer?: HistorySummarizerPort;
  readonly modelStepRunner: ModelStepRunner;
  readonly providerDescriptor: ProviderDescriptorPort;
  readonly turnDurability: TurnDurabilityPort;
  readonly toolLifecycle: ToolLifecyclePort;
  readonly runtimeMetadata: RuntimeMetadata;
  readonly modelRouting: ModelRoutingPolicy;
  readonly cancellation: Cancellation;
  readonly suspension?: Suspension;
  readonly approvalResolution?: ApprovalResolutionPort;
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
  /**
   * W4 §3.2-4. Absent in every composition without a source model, and the loop
   * behaves exactly as it did before when it is: no freeze, no fallback, the
   * recovery decision alone.
   */
  readonly sourceFailover?: SourceFailoverPort;
}

// The memory port family moved to its own module at the ceiling; re-exported so
// every importer of the contract file is untouched.
export type {
  DurableMemorySnippet,
  EvidenceMemorySnippet,
  MemoryReadPort,
  MemoryRecallSnippet,
  MemorySourceRef,
  MemoryWritePort,
  MemoryWriteReceipt,
} from './memory-ports.js';
export type { AssembledPart, InboundAttachment };
