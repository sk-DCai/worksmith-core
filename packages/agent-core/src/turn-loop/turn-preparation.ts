import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  MODEL_USAGE_FRAGMENT_LIMIT,
  SKILL_REFUSAL_FRAGMENT_PREFIX,
} from '@worksmith/protocol';
import type { ModelMessage, ToolSet, UserContent } from 'ai';
import { buildRuntimeIdentityContext } from '../agents/identity-context.js';
import {
  type EvidenceToolCallFinishEvent,
  projectToolFinishEvidence,
  projectUserMessageEvidence,
} from '../memory/evidence-capture.js';
import { renderStableSkillIndex } from '../prompts/stable-skill-index.js';
import {
  appendVolatileUserContext,
  renderVolatileTurnContext,
} from '../prompts/volatile-context.js';
import { createDirectorySpillStore, type SpillStore } from '../spill/local-store.js';
import { createToolResultSpill } from '../spill/policy.js';
import { DelegationUpgradeRefusal } from '../tools/delegation/delegation-upgrade-refusal.js';
import { type SkillIndexEntry, skillIndexSchema } from '../tools/skills/catalogue-port.js';
import { getGatedToolMetadata } from '../tools/tool-metadata.js';
import { assembleUserContent } from './attachment-parts.js';
import { canonicalHash } from './canonical-hash.js';
import { createDefaultPromptBuilder } from './default-prompt-builder.js';
import { personAuthoredPrompt } from './person-authored-input.js';
import { resolveTurnModelId } from './resolve-turn-model.js';
import { invalidTurn, safeLogContext, safeTurnError } from './safe-errors.js';
import type { SkillContextResult } from './skill-context-port.js';
import { loadMentionedSkills, mentionedSkillNames } from './skill-mentions.js';
import { refuseToolsWhileSuspended } from './suspension-refusal.js';
import {
  summarizeToolResultForEvidence,
  wrapToolsWithToolFinishCallback,
} from './tool-evidence-runtime.js';
import { safeCall } from './turn-helpers.js';
import type {
  AgentRuntimeSnapshot,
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
  /** The person's shaped content, then the volatile block (L2-3) appended once. */
  readonly userContent: UserContent;
  readonly modelId: string;
  /** The stable block (L2-3): byte-identical from turn to turn for an unchanged agent. */
  readonly instructions: string;
  readonly instructionFragments: readonly { readonly name: string; readonly hash: string }[];
  readonly tools: ToolSet;
  readonly identity: ReturnType<typeof buildRuntimeIdentityContext>;
  /**
   * The capability-epoch inputs this preparation resolved (plan §3.2-5), minus
   * the tool fingerprint the caller already computes.
   *
   * Surfaced from here rather than re-derived because THIS is where the prompt's
   * inputs are actually assembled — and hashing the finished `instructions`
   * instead would fold in the memory digest, the explicit-teach note and the
   * clock: the first two change with the user's sentence and the third changes
   * every minute on its own. That is the per-turn drift §3.2-5 forbids: the
   * epoch must move when the AGENT changes, never when the question or the
   * time does.
   */
  readonly capabilitySurface: PreparedCapabilitySurface;
}

/** The prompt-rendered half of {@link CapabilityEpochInput}. */
export interface PreparedCapabilitySurface {
  readonly persona: string | null;
  readonly title: string | null;
  /**
   * Always null today: `AgentRuntimeSnapshot` carries no description, and the
   * epoch names the field so adding one is a value change under a bumped
   * algorithm version rather than a new field nobody notices.
   */
  readonly description: string | null;
  readonly skillIndex: string | null;
  /**
   * The rules text the prompt renders. Today that is the design-system fragment
   * — the only agent-scoped, prompt-rendered, rules-shaped input that exists;
   * the base system rules are a build constant and cannot move within one
   * version. W5's authored rules join it, which is exactly the widening
   * `CAPABILITY_EPOCH_ALGORITHM_VERSION` exists to announce.
   */
  readonly rulesText: string | null;
}

export type PrepareAgentTurnError = {
  readonly kind: 'history_unavailable' | 'tool_registry_failed' | 'validation';
  readonly message: string;
  readonly correlationId?: string;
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

  // Loaded ONCE and shared: the agent row is both the model hint's fallback and
  // the persona the prompt builder renders. Best-effort — a throwing port is
  // indistinguishable from an agent with no defaults (both already collapsed to
  // the same `validation` refusal below), so hoisting it cannot turn a turn that
  // runs today into one that fails.
  const agentSnapshot = await safeCall(input.ports.logger, 'agent.loadAgentRuntimeConfig', () =>
    input.ports.agent.loadAgentRuntimeConfig({ agentId: input.turn.agentId, runId: input.runId })
  );
  const modelResult = resolveModelHint(input.turn, agentSnapshot, input.ports.logger);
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
    return { ok: false, error: invalidTurn(input.ports.logger, 'model_capabilities_missing') };
  }
  const userContent = await assembleUserContent({
    text: input.turn.prompt,
    attachments: attachmentResult.value,
    capabilities,
    messageId: input.turn.inputMessageId,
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

  // S-1: only the person's own words teach, or load a skill by mention.
  const personPrompt = personAuthoredPrompt(input.turn, input.ports);
  const promptContext = await loadPromptContext({
    turn: input.turn,
    ports: input.ports,
    digestLimit: input.digestLimit,
    inventory: toolsResult.value.inventory,
    personPrompt,
    runId: input.runId,
  });
  const prompt = await resolvePrompt(input.ports.promptBuilder, {
    agentId: input.turn.agentId,
    conversationId: input.turn.conversationId,
    ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
    ...(input.turn.projectId ? { projectId: input.turn.projectId } : {}),
    // Read only by the explicit-teach disclosure: empty unless the person wrote
    // this run's input (S-1), so the model is never told a peer's line is saved.
    userPrompt: personPrompt ?? '',
    digestSnippets: promptContext.digestHits,
    designSystem: promptContext.designSystem,
    skillContextSection: promptContext.skillContextSection,
    verifiedSkillContext: promptContext.verifiedSkillContext,
    skillIndex: promptContext.skillIndex,
    turnContextNotes: toolsResult.value.turnContextNotes,
    agentPersona: agentPersona(agentSnapshot),
    agentGuidance: nonBlank(agentSnapshot?.guidance),
    // The clock the prompt states. Read from the loop's injected `now`, not from
    // `Date.now()`, so a test can prepare two turns an hour apart; and kept out
    // of `capabilitySurface` below, where a per-turn value would re-fingerprint
    // the agent every minute.
    nowMs: input.now(),
    timeZone: hostTimeZone(),
  });

  return {
    ok: true,
    value: {
      history: historyResult.value,
      userContent: appendVolatileUserContext(
        userContent,
        renderVolatileTurnContext([prompt.volatileContext, ...promptContext.skillRefusals])
      ),
      modelId,
      instructions: prompt.instructions,
      instructionFragments: await skillUsageFragments(prompt, promptContext.skillVolatileSections),
      tools: toolsResult.value.tools,
      identity: buildRuntimeIdentityContext({
        agentId: input.turn.agentId,
        userId: input.turn.userId ?? null,
        conversationId: input.turn.conversationId,
        taskId: input.turn.taskId ?? null,
      }),
      // The app's guidance stays out: it follows the posture, the kind and set-up,
      // and the posture already moves the epoch through the tools it offers.
      capabilitySurface: {
        persona: agentPersona(agentSnapshot),
        title: agentTitle(agentSnapshot),
        description: null,
        // The index, never bodies: a mentioned skill's body is per-turn text.
        skillIndex: promptContext.skillIndex
          ? renderStableSkillIndex(promptContext.skillIndex)
          : promptContext.skillContextSection,
        rulesText: promptContext.designSystem,
      },
    },
  };
}

export async function captureUserEvidence(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
  readonly now: number;
}): Promise<void> {
  // "User said" evidence is the person's own turn (`taught`, rendered unfenced,
  // promoted by curation). A run the person did not start has no such turn (S-1).
  const prompt = personAuthoredPrompt(input.turn, input.ports);
  if (prompt === null) return;
  await captureEvidence({
    port: input.ports.evidenceCapture,
    logger: input.ports.logger,
    runId: input.runId,
    evidence: projectUserMessageEvidence({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      messageId: input.turn.inputMessageId,
      prompt,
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
        ...(turn.taskId ? { taskId: turn.taskId } : {}),
        agentRunId: turn.agentRunId,
      }),
    };
  } catch {
    return {
      ok: false as const,
      error: safeTurnError('history_unavailable'),
    };
  }
}

function resolveModelHint(
  turn: RunAgentTurnInput,
  agent: AgentRuntimeSnapshot | null,
  logger: Pick<Logger, 'warn'>
) {
  if (turn.modelId) return { ok: true as const, value: turn.modelId };
  // This is only a model hint inside an already-selected provider runtime; it
  // never infers or changes providers. Production start paths always supply
  // turn.modelId from the validated exact provider/model selection upstream.
  if (agent?.defaultModelId) {
    return { ok: true as const, value: agent.defaultModelId };
  }
  return { ok: false as const, error: invalidTurn(logger, 'model_hint_missing') };
}

/**
 * The IANA zone this desktop's clock is displayed in.
 *
 * Resolved here, at the turn boundary, rather than inside the fragment builder:
 * the builder takes the instant and the zone as arguments so its output is a
 * pure function of them, and this is the only layer that knows which machine the
 * turn is running on. A host with no resolvable zone falls back to UTC rather
 * than costing the user a turn.
 */
function hostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The display name as the identity block renders it: real text, or nothing at all. */
function agentTitle(agent: AgentRuntimeSnapshot | null): string | null {
  const title = agent?.displayName;
  return typeof title === 'string' && title.trim().length > 0 ? title : null;
}

/** The persona as the prompt builder wants it: real text, or nothing at all. */
function agentPersona(agent: AgentRuntimeSnapshot | null): string | null {
  return nonBlank(agent?.persona);
}

function nonBlank(text: string | undefined): string | null {
  return typeof text === 'string' && text.trim().length > 0 ? text : null;
}

async function loadAttachments(turn: RunAgentTurnInput, ports: RunAgentTurnPorts) {
  if (!turn.hasAttachments) return { ok: true as const, value: [] };
  try {
    return {
      ok: true as const,
      value: await ports.history.loadInboundAttachments({
        messageId: turn.inputMessageId,
        runtimeRunId: turn.agentRunId,
        agentId: turn.agentId,
        ...(turn.taskId === undefined ? {} : { taskId: turn.taskId }),
        ...(turn.attachmentIds === undefined ? {} : { attachmentIds: turn.attachmentIds }),
      }),
    };
  } catch {
    return {
      ok: false as const,
      error: safeTurnError('history_unavailable'),
    };
  }
}

async function loadPromptContext(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly digestLimit: number;
  readonly inventory: {
    readonly tools: readonly string[];
    readonly capabilities: readonly string[];
  };
  readonly personPrompt: string | null;
  readonly runId: string;
}): Promise<{
  readonly skillContextSection: string | null;
  readonly verifiedSkillContext: LoadedSkillContext | null;
  readonly skillIndex: readonly SkillIndexEntry[] | null;
  readonly designSystem: string | null;
  readonly digestHits: readonly MemoryRecallSnippet[];
  readonly skillVolatileSections: readonly { readonly name: string; readonly text: string }[];
  readonly skillRefusals: readonly string[];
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
      ports.skillContext.loadAvailableSkillsContext({
        ...shared,
        runId: input.runId,
        inventory: input.inventory,
      })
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
  const verified = loadedSkillContextSchema.safeParse(skillContextSection);
  const skillIndex = attachedSkillIndex(skillContextSection, ports.logger);
  const personPrompt = input.personPrompt;
  const selectedNames =
    turn.skillIds === undefined
      ? skillIndex && personPrompt
        ? mentionedSkillNames(personPrompt, skillIndex)
        : []
      : turn.skillIds;
  const mentioned =
    selectedNames.length > 0
      ? await safeCall(ports.logger, 'skillContext.readAttachedSkill', () =>
          loadMentionedSkills(
            ports.skillContext,
            { ...shared, runId: input.runId, inventory: input.inventory },
            selectedNames
          )
        )
      : null;
  for (const section of mentioned?.sections ?? []) {
    if (section.name.startsWith(SKILL_REFUSAL_FRAGMENT_PREFIX)) {
      try {
        ports.logger.warn('mentioned skill was not loaded', {
          skillId: section.name.slice(SKILL_REFUSAL_FRAGMENT_PREFIX.length),
          runId: input.runId,
          ...safeLogContext('skill_load_refused'),
        });
      } catch {
        // A diagnostic sink cannot erase the model-visible refusal.
      }
    }
  }
  return {
    skillContextSection: typeof skillContextSection === 'string' ? skillContextSection : null,
    verifiedSkillContext: verified.success ? verified.data : (mentioned?.context ?? null),
    skillIndex,
    designSystem: designSystem ?? null,
    digestHits: digestHits ?? [],
    skillVolatileSections: mentioned?.sections ?? [],
    skillRefusals: mentioned?.refusals ?? [],
  };
}

/** Volatile names ride the frozen checkpoint's usage lane, never the stable prompt bytes. */
async function skillUsageFragments(
  prompt: Pick<PreparedAgentTurn, 'instructions' | 'instructionFragments'>,
  sections: readonly { readonly name: string; readonly text: string }[]
): Promise<PreparedAgentTurn['instructionFragments']> {
  if (sections.length === 0) return prompt.instructionFragments;
  const stable =
    prompt.instructionFragments.length >= MODEL_USAGE_FRAGMENT_LIMIT - 1
      ? [{ name: 'instructions (opaque)', hash: await canonicalHash(prompt.instructions) }]
      : prompt.instructionFragments;
  const slots = MODEL_USAGE_FRAGMENT_LIMIT - 1 - stable.length;
  const prioritized = [
    ...sections.filter(({ name }) => name.startsWith(SKILL_REFUSAL_FRAGMENT_PREFIX)),
    ...sections.filter(({ name }) => !name.startsWith(SKILL_REFUSAL_FRAGMENT_PREFIX)),
  ];
  const individual = prioritized.slice(0, prioritized.length <= slots ? slots : slots - 1);
  const hashed = await Promise.all(
    individual.map(async ({ name, text }) => ({ name, hash: await canonicalHash(text) }))
  );
  if (individual.length === prioritized.length) return [...stable, ...hashed];
  const remaining = prioritized.slice(individual.length);
  const omittedRefusals = remaining.filter(({ name }) =>
    name.startsWith(SKILL_REFUSAL_FRAGMENT_PREFIX)
  ).length;
  return [
    ...stable,
    ...hashed,
    omittedRefusals > 0
      ? {
          name: `volatile:skill-refused+${omittedRefusals}`,
          hash: await canonicalHash({ omittedCount: remaining.length, omittedSections: remaining }),
        }
      : {
          name: `volatile:skills+${remaining.length}`,
          hash: await canonicalHash(remaining),
        },
  ];
}

/** A provider's attached-skill index, validated at the boundary; an invalid one is dropped loudly. */
function attachedSkillIndex(
  value: SkillContextResult,
  logger: RunAgentTurnPorts['logger']
): readonly SkillIndexEntry[] | null {
  if (value === null || typeof value === 'string' || value.kind !== 'attached-skill-index') {
    return null;
  }
  const parsed = skillIndexSchema.safeParse(value.entries);
  if (parsed.success) return parsed.data.length > 0 ? parsed.data : null;
  logger.warn(
    'skillContext returned an invalid skill index',
    safeLogContext('skill_index_invalid')
  );
  return null;
}

async function buildTools(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly modelId: string;
  readonly runId: string;
  readonly now: () => number;
  readonly extendTools?: (tools: ToolSet, modelId: string) => ToolSet;
}): Promise<
  | {
      readonly ok: true;
      readonly value: {
        readonly tools: ToolSet;
        readonly inventory: {
          readonly tools: readonly string[];
          readonly capabilities: readonly string[];
        };
        readonly turnContextNotes: readonly string[];
      };
    }
  | { readonly ok: false; readonly error: PrepareAgentTurnError }
> {
  try {
    const registeredTools = await input.ports.toolRegistry.buildTools({
      agentId: input.turn.agentId,
      conversationId: input.turn.conversationId,
      // The runtime run identity, so a registry can scope its tools per RUN and
      // not only per agent (the desk's per-chat folder scope).
      runId: input.runId,
      modelId: input.modelId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      ...(input.turn.projectId ? { projectId: input.turn.projectId } : {}),
      ...(input.turn.localFileNodeId ? { localFileNodeId: input.turn.localFileNodeId } : {}),
      ...(input.turn.localFileWorkspaceGrantId
        ? { localFileWorkspaceGrantId: input.turn.localFileWorkspaceGrantId }
        : {}),
    });
    const extended = input.extendTools
      ? input.extendTools(registeredTools, input.modelId)
      : registeredTools;
    const tools = input.ports.suspension
      ? refuseToolsWhileSuspended(extended, input.ports.suspension)
      : extended;
    const callback = createToolFinishCallback({
      turn: input.turn,
      ports: input.ports,
      tools,
      runId: input.runId,
      now: input.now,
    });
    return {
      ok: true,
      value: {
        turnContextNotes: await turnContextNotes(tools, input.ports.logger),
        inventory: {
          tools: Object.keys(tools),
          capabilities: [
            ...new Set(
              Object.values(tools).flatMap((definition) => {
                const metadata = getGatedToolMetadata(definition);
                return metadata ? [metadata.permissionKey] : [];
              })
            ),
          ],
        },
        tools: wrapToolsWithToolFinishCallback(
          tools,
          callback,
          input.now,
          input.ports.logger,
          {
            runId: input.runId,
            port: input.ports.toolLifecycle,
            cancellation: input.ports.cancellation,
          },
          // The spill policy (§3.2-8): sized once on arrival, `read` exempt; the
          // full output goes to the agent's workspace (L2-4).
          createToolResultSpill({ logger: input.ports.logger, ...spillTarget(input) })
        ),
      },
    };
  } catch (cause) {
    return {
      ok: false,
      error:
        cause instanceof DelegationUpgradeRefusal
          ? new DelegationUpgradeRefusal()
          : safeTurnError('tool_registry_failed'),
    };
  }
}

/** Where this run's full tool outputs go (L2-4), when the host names a place. */
function spillTarget(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly runId: string;
}): { readonly store?: SpillStore } {
  const outputs = input.ports.toolOutputs;
  if (outputs === undefined) return {};
  const { agentId, taskId } = input.turn;
  return {
    store: createDirectorySpillStore({
      directory: () =>
        outputs.directoryFor({ agentId, ...(taskId ? { taskId } : {}), runId: input.runId }),
    }),
  };
}

/**
 * Live tool context for the volatile block (L2-3), in registry order. Read from
 * gate metadata before the lifecycle wrap, which does not carry it. A note that
 * fails to read is left out; the tool itself still enforces live grants.
 */
async function turnContextNotes(
  tools: ToolSet,
  logger: RunAgentTurnPorts['logger']
): Promise<string[]> {
  const notes = await Promise.all(
    Object.values(tools).map(async (definition) => {
      const read = getGatedToolMetadata(definition)?.turnContext;
      if (read === undefined) return [];
      try {
        const note = await read();
        return note ? [note] : [];
      } catch {
        logger.warn('tool turn context failed', safeLogContext('tool_turn_context_failed'));
        return [];
      }
    })
  );
  return notes.flat();
}

function createToolFinishCallback(input: {
  readonly turn: RunAgentTurnInput;
  readonly ports: RunAgentTurnPorts;
  readonly tools: ToolSet;
  readonly runId: string;
  readonly now: () => number;
}): ((event: EvidenceToolCallFinishEvent) => Promise<void>) | undefined {
  if (!input.ports.evidenceCapture) return undefined;
  return async (event) => {
    if (!event.success) return;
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
        ...safeLogContext('evidence_capture_failed'),
      });
    }
  } catch {
    input.logger.warn('evidenceCapture.upsert threw', {
      runId: input.runId,
      sourceKey: input.evidence.sourceKey,
      ...safeLogContext('evidence_capture_threw'),
    });
  }
}

async function resolvePrompt(
  builder: PromptBuilder | undefined,
  promptInput: PromptBuilderInput
): Promise<
  Pick<PreparedAgentTurn, 'instructions' | 'instructionFragments'> & {
    readonly volatileContext: string | null;
  }
> {
  const selected = builder ?? DEFAULT_PROMPT_BUILDER;
  const rendered = selected.buildWithFragments
    ? await selected.buildWithFragments(promptInput)
    : { instructions: await selected.build(promptInput), fragments: [] };
  // Reject misleading provenance while preserving the builder's exact prompt.
  const validFragments =
    rendered.fragments.length > 0 &&
    rendered.fragments.map((fragment) => fragment.text).join('') === rendered.instructions &&
    rendered.fragments.every(
      (fragment) =>
        fragment.name.length > 0 && fragment.name.length <= 120 && fragment.name !== 'tools'
    ) &&
    new Set(rendered.fragments.map((fragment) => fragment.name)).size ===
      rendered.fragments.length &&
    // At most 32 layers including tools, so a complete replacement still fits
    // RunUsage's 64 changed-fragment names (removed plus added).
    rendered.fragments.length <= MODEL_USAGE_FRAGMENT_LIMIT - 1;
  const fragments = validFragments
    ? rendered.fragments
    : [{ name: 'instructions (opaque)', text: rendered.instructions }];
  return {
    instructions: rendered.instructions,
    volatileContext: 'volatileContext' in rendered ? (rendered.volatileContext ?? null) : null,
    instructionFragments: await Promise.all(
      fragments.map(async (fragment) => ({
        name: fragment.name,
        hash: await canonicalHash(fragment.text),
      }))
    ),
  };
}
