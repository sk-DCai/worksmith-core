import { type ModelMessage, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  DESIGN_SYSTEM_TAG,
  SKILL_CONTEXT_MAX_CHARS,
  SKILL_CONTEXT_TAG,
  TRUNCATION_DISCLOSURE_PREFIX,
  UNTRUSTED_DESIGN_SYSTEM_NOTICE,
  UNTRUSTED_SKILL_CONTEXT_NOTICE,
} from '../../prompts/fragment-builders.js';
import { createDefaultCompactionHooks } from '../context-compaction.js';
import { createDefaultPromptBuilder } from '../default-prompt-builder.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { requiredMediaKindsFromAttachments, resolveTurnModelId } from '../resolve-turn-model.js';
import { runAgentTurn } from '../run-agent-turn.js';
import {
  createSpawnSubagentTool,
  createSubagentRunner,
  SPAWN_SUBAGENT_TOOL_NAME,
} from '../subagent-runner.js';
import type {
  ModelStepInput,
  ModelStepRunner,
  PromptBuilderInput,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  ToolRegistry,
} from '../types.js';

const MODEL_ROUTING = {
  defaultModelByTask: {
    chat: 'anthropic/claude-haiku-4-5-20251001',
    plan: 'anthropic/claude-haiku-4-5-20251001',
    summary: 'anthropic/claude-haiku-4-5-20251001',
    tool_assist: 'anthropic/claude-haiku-4-5-20251001',
  },
  candidateModelIds: [],
  capabilitiesByModelId: {
    'anthropic/claude-haiku-4-5-20251001': { image: true, file: true, audio: false },
  },
} as const;

function fakeToolRegistry(toolNames: readonly string[] = []): ToolRegistry {
  return {
    buildTools: async () =>
      Object.fromEntries(
        toolNames.map((name) => [
          name,
          tool({
            description: `noop ${name}`,
            inputSchema: z.object({}).strict(),
            execute: async () => ({ ok: true }),
          }),
        ])
      ),
  };
}

function buildPorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  const modelStepRunner: ModelStepRunner = overrides.modelStepRunner ?? {
    runModelStep: async () => ({
      uiMessages: [
        {
          id: 'asst-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'ok' }],
        } as UIMessage,
      ],
      responseMessages: [],
      step: { toolCalls: [], toolResults: [] },
      finishReason: 'stop',
    }),
  };
  return {
    history: overrides.history ?? {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: overrides.toolRegistry ?? fakeToolRegistry(),
    timelineProjection: overrides.timelineProjection ?? {
      writeMessageTimeline: async () => ({ ok: true, value: undefined }),
    },
    modelStepRunner,
    providerDescriptor: overrides.providerDescriptor ?? {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: overrides.turnDurability ?? createInMemoryTurnDurability(),
    toolLifecycle: overrides.toolLifecycle ?? createInMemoryToolLifecycle(),
    runtimeMetadata: overrides.runtimeMetadata ?? { getRunId: () => 'run-1' },
    modelRouting: overrides.modelRouting ?? MODEL_ROUTING,
    cancellation: overrides.cancellation ?? {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: overrides.memoryRead ?? {
      recallDigest: async () => [],
      search: async () => [],
    },
    memoryWrite: overrides.memoryWrite ?? {
      upsert: async () => ({ ok: true, value: { redaction: { applied: false, patterns: [] } } }),
    },
    skillContext: overrides.skillContext ?? {
      loadAvailableSkillsContext: async () => null,
    },
    agent: overrides.agent ?? {
      loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }),
    },
    designSystem: overrides.designSystem ?? {
      loadDesignSystem: async () => null,
    },
    costMeter: overrides.costMeter ?? { recordModelUsage: async () => {} },
    artifactPromotion: overrides.artifactPromotion ?? {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ({ ok: true, value: undefined }),
      promoteRunOutputs: async () => ({
        ok: true,
        value: { promoted: 0, unchanged: 0, skipped: 0 },
      }),
    },
    logger: overrides.logger ?? { info: () => {}, warn: () => {}, error: () => {} },
    ...(overrides.assembleContextHooks
      ? { assembleContextHooks: overrides.assembleContextHooks }
      : {}),
  };
}

function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'msg-in-1',
    prompt: 'Hello',
    hasAttachments: false,
    modelId: 'anthropic/claude-haiku-4-5-20251001',
    agentRunId: 'run-1',
    ...overrides,
  };
}

describe('default prompt builder', () => {
  const buildFull = (overrides: Partial<PromptBuilderInput> = {}) =>
    createDefaultPromptBuilder().build({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      userPrompt: 'hi',
      digestSnippets: [{ text: 'Acme prefers spreadsheets', score: 0.9 }],
      designSystem: 'Spacing is a 4px grid.',
      skillContextSection: 'Available skills:\n- demo-skill',
      agentPersona: 'Answer like a research analyst.',
      ...overrides,
    });

  // F-60. The skill-context section used to travel as `templateHeader`, which
  // `buildSystemPrompt` placed at position ZERO — above the base rules and above
  // the persona — undelimited, silently cut at 2,000 characters, and pinned
  // there by the assertion this one replaces. Its intended content source is a
  // file-authored SKILL.md, so that was a prompt-injection seam held open by a
  // regression test. File-authored context now sits BELOW every rule it must not
  // override, and the assertion pins the order rather than the seam.
  it('puts the base rules first and file-authored context last', async () => {
    const prompt = await buildFull();
    expect(prompt).toContain('You are an AI agent assisting a user inside Worksmith');
    expect(prompt).toContain('Agent: agent-1.');
    expect(prompt).toContain('Conversation: conv-1.');
    expect(prompt).toContain('Acme prefers spreadsheets');

    const positions = [
      'You are an AI agent',
      'Answer like a research analyst.',
      'Spacing is a 4px grid.',
      'Acme prefers spreadsheets',
      'Available skills:',
    ].map((needle) => prompt.indexOf(needle));
    expect(positions.some((index) => index < 0)).toBe(false);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  // The framing mirrors the capability facade's `UNTRUSTED_CAPABILITY_NOTICE`,
  // which leads every app-authored payload rather than trailing it, so the note
  // cannot be read after the content it governs.
  it('delimits skill context as data and leads it with the notice', async () => {
    const prompt = await buildFull();
    expect(prompt).toContain(UNTRUSTED_SKILL_CONTEXT_NOTICE);
    expect(prompt).toContain(`<${SKILL_CONTEXT_TAG}>`);
    expect(prompt).toContain(`</${SKILL_CONTEXT_TAG}>`);
    expect(prompt.indexOf(UNTRUSTED_SKILL_CONTEXT_NOTICE)).toBeLessThan(
      prompt.indexOf(`<${SKILL_CONTEXT_TAG}>`)
    );
    expect(prompt.indexOf('You are an AI agent')).toBeLessThan(
      prompt.indexOf(UNTRUSTED_SKILL_CONTEXT_NOTICE)
    );
  });

  // `buildDesignSystemFragment` injected raw text with no heading and no framing
  // at all — the weakest of the repo's three prompt-injection habits.
  it('delimits the design system as data and leads it with the notice', async () => {
    const prompt = await buildFull();
    expect(prompt).toContain(UNTRUSTED_DESIGN_SYSTEM_NOTICE);
    expect(prompt.indexOf(UNTRUSTED_DESIGN_SYSTEM_NOTICE)).toBeLessThan(
      prompt.indexOf('Spacing is a 4px grid.')
    );
    expect(prompt).toContain(`</${DESIGN_SYSTEM_TAG}>`);
  });

  // F-27. The base rules told the model to reach for `tool_search`/`tool_load`;
  // neither has ever existed, and a live run spent a step discovering that.
  it('never advertises a tool-discovery mechanism that does not exist', async () => {
    const prompt = await buildFull();
    expect(prompt).not.toContain('tool_search');
    expect(prompt).not.toContain('tool_load');
    expect(prompt).toContain('Use available tools when they improve the result.');
  });

  it('discloses skill-context truncation in the prompt instead of cutting silently', async () => {
    const short = await buildFull();
    expect(short).not.toContain(TRUNCATION_DISCLOSURE_PREFIX);

    const prompt = await buildFull({
      skillContextSection: `Available skills:\n${'s'.repeat(SKILL_CONTEXT_MAX_CHARS)}`,
    });
    expect(prompt).toContain(TRUNCATION_DISCLOSURE_PREFIX);
    expect(prompt).toContain(`${SKILL_CONTEXT_MAX_CHARS} characters`);
    expect(prompt.indexOf(TRUNCATION_DISCLOSURE_PREFIX)).toBeLessThan(
      prompt.indexOf(`<${SKILL_CONTEXT_TAG}>`)
    );
  });

  // QA 2026-08-04: Worksmith deterministically persisted an explicit teach while
  // the model, told nothing about that behavior, claimed it could not guarantee
  // persistence. The disclosure is scoped to turns that actually carry an
  // eligible explicit teach — it never advertises a general memory-writing tool.
  describe('explicit-teach disclosure', () => {
    const build = (userPrompt: string) =>
      createDefaultPromptBuilder().build({
        agentId: 'agent-1',
        conversationId: 'conv-1',
        userPrompt,
        digestSnippets: [],
        designSystem: null,
        skillContextSection: null,
        agentPersona: null,
      });

    it('discloses deterministic persistence when the turn carries an eligible teach', async () => {
      const prompt = await build(
        'remember that our test fiscal year ends in March. Reply briefly.'
      );
      expect(prompt).toContain('Worksmith will attempt');
      expect(prompt).toContain('durable agent memory');
      expect(prompt).toContain('receipt is the authority');
      expect(prompt).not.toContain('will be remembered');
      expect(prompt).not.toContain('confirms the save');
      // Scoped honestly: no claim of a callable memory tool.
      expect(prompt).not.toContain('memory tool');
    });

    it.each([
      ['plain prompt', 'Hello, how are you?'],
      ['task reminder, not a teach', 'remember to buy milk'],
      ['question, not a teach', 'Do you remember my favorite color?'],
      ['junk teach fails the quality guard', `Remember: ${'x'.repeat(1_201)}`],
    ])('stays silent for a %s', async (_label, userPrompt) => {
      const prompt = await build(userPrompt);
      expect(prompt).not.toContain('Worksmith will attempt');
    });

    // F-35 inverted. F-35 was "refuses out loud, complies silently"; this is
    // "promises fidelity out loud, redacts silently". The user's message reaches
    // the model unmasked, the durable row is masked, and nothing told the model
    // the two differ — so it reported the value "recorded exactly as written"
    // while the row read "[redacted]". The disclosure runs the same masker the
    // write authority will run, over the same capped candidate set, so the two
    // cannot diverge.
    describe('redaction disclosure', () => {
      const SECRET = 'correcthorsebattery';

      it('tells the model the value will be masked', async () => {
        const prompt = await build(`Remember: the staging password is ${SECRET}`);
        expect(prompt).toContain('Worksmith will attempt');
        expect(prompt).toContain('mask');
        expect(prompt).toContain('[redacted]');
        expect(prompt).toContain('credential_prose');
      });

      it('never echoes the secret back into the prompt it builds', async () => {
        const prompt = await build(`Remember: the staging password is ${SECRET}`);
        // The user message itself is not part of the system prompt; the
        // disclosure must not smuggle the value in behind it.
        expect(prompt).not.toContain(SECRET);
      });

      it('stays silent when the teach carries nothing to mask', async () => {
        const prompt = await build('Remember: our test fiscal year ends in March');
        expect(prompt).toContain('Worksmith will attempt');
        expect(prompt).not.toContain('[redacted]');
        expect(prompt).not.toContain('credential_prose');
      });

      it('stays silent when the message has a credential but no eligible teach', async () => {
        const prompt = await build(`the staging password is ${SECRET}`);
        expect(prompt).not.toContain('Worksmith will attempt');
        expect(prompt).not.toContain('[redacted]');
      });
    });

    it('discloses only the capped candidate set when more than three facts are taught', async () => {
      const prompt = await build(
        [
          'Remember: durable fact one',
          'Remember: durable fact two',
          'Remember: durable fact three',
          'Remember: durable fact four',
        ].join('\n')
      );
      expect(prompt).toContain('the first 3 eligible facts');
      expect(prompt).toContain('Persistence can fail');
    });
  });
});

describe('model resolution', () => {
  const routingPolicy = {
    defaultModelByTask: {
      chat: 'local/chat',
      plan: 'local/plan',
      summary: 'local/summary',
      tool_assist: 'local/tool-assist',
    },
    candidateModelIds: ['local/vision'],
    capabilitiesByModelId: {
      'local/chat': { image: false, file: false, audio: false },
      'local/plan': { image: false, file: false, audio: false },
      'local/summary': { image: false, file: false, audio: false },
      'local/tool-assist': { image: false, file: false, audio: false },
      'local/vision': { image: true, file: true, audio: true },
    },
  } as const;

  it('honors valid hints and derives required media', () => {
    expect(
      resolveTurnModelId({
        routingPolicy,
        hintedModelId: 'local/vision',
        attachments: [],
      })
    ).toBe('local/vision');
    expect(
      requiredMediaKindsFromAttachments([
        {
          fileId: 'f1',
          filename: 'a.png',
          mimeType: 'image/png',
          hash: 'h',
          signedUrl: 'https://example.test/a.png',
        },
        {
          fileId: 'f2',
          filename: 'a.wav',
          mimeType: 'audio/wav',
          hash: 'h',
          signedUrl: 'https://example.test/a.wav',
        },
      ]).sort()
    ).toEqual(['audio', 'image']);
  });

  it('does not require native audio after a trusted voice attachment becomes text', () => {
    expect(
      requiredMediaKindsFromAttachments([
        {
          fileId: 'voice-1',
          filename: 'voice.ogg',
          mimeType: 'audio/ogg',
          hash: 'h',
          text: 'Voice note transcript:\nHello.',
        },
      ])
    ).toEqual([]);
  });

  it('selects only configured models as attachment fallbacks', () => {
    expect(
      resolveTurnModelId({
        routingPolicy,
        hintedModelId: 'local/chat',
        attachments: [
          {
            fileId: 'f1',
            filename: 'a.png',
            mimeType: 'image/png',
            hash: 'h',
            signedUrl: 'https://example.test/a.png',
          },
        ],
      })
    ).toBe('local/vision');
  });

  it('keeps the pinned model when nothing configured can read the attachment', () => {
    // A text-only fleet — a local Ollama profile, say — plus a PDF. `selectModel`
    // throws for this, and the throw used to escape `prepareAgentTurn` and
    // `runAgentTurn` uncaught, so the run died. The turn now proceeds on the
    // model the user pinned and `assembleUserContent` discloses the attachment
    // as text, so the model can say it cannot read the file.
    const textOnly = {
      ...routingPolicy,
      candidateModelIds: [],
      capabilitiesByModelId: { 'local/chat': { image: false, file: false, audio: false } },
    };
    const pdf = {
      fileId: 'f1',
      filename: 'brief.pdf',
      mimeType: 'application/pdf',
      hash: 'h',
      signedUrl: 'https://example.test/brief.pdf',
    };

    expect(
      resolveTurnModelId({
        routingPolicy: textOnly,
        hintedModelId: 'local/chat',
        attachments: [pdf],
      })
    ).toBe('local/chat');
    expect(resolveTurnModelId({ routingPolicy: textOnly, attachments: [pdf] })).toBe('local/chat');
  });
});

describe('context compaction', () => {
  it('preserves short histories and prunes oversized histories', () => {
    const hooks = createDefaultCompactionHooks();
    const short: ModelMessage[] = [
      { role: 'user', content: 'short' },
      { role: 'assistant', content: 'ok' },
    ];
    expect(hooks.compactMessages?.(short, {})).toBe(short);

    const big = 'x'.repeat(120_000);
    const messages: ModelMessage[] = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: big,
    }));
    expect((hooks.compactMessages?.(messages, {}) ?? messages).length).toBeLessThan(
      messages.length
    );
  });
});

describe('subagent wiring', () => {
  it('runs a child in an isolated conversation and returns its actual output', async () => {
    let childToolNames: readonly string[] = [];
    let childConversationId = '';
    const projectedConversations: string[] = [];
    const parentPorts = buildPorts({
      toolRegistry: fakeToolRegistry(['read', 'write', SPAWN_SUBAGENT_TOOL_NAME]),
      timelineProjection: {
        writeMessageTimeline: async (input) => {
          projectedConversations.push(input.conversationId);
          return { ok: true, value: undefined };
        },
      },
      modelStepRunner: {
        runModelStep: async (input) => {
          childToolNames = Object.keys(input.tools);
          const userMessage = input.messages.findLast((message) => message.role === 'user');
          childConversationId = input.runtimeContext.conversationId ?? '';
          expect(userMessage).toBeDefined();
          return {
            uiMessages: [
              {
                id: 'child-assistant-1',
                role: 'assistant',
                parts: [
                  { type: 'text', text: 'The deal closes Friday.' },
                  {
                    type: 'data-result',
                    id: 'child-data-1',
                    data: { resultRefId: 'child-ref-1' },
                  },
                ],
              } as UIMessage,
            ],
            responseMessages: [],
            step: { toolCalls: [], toolResults: [] },
            finishReason: 'stop',
          };
        },
      },
    });
    const runner = createSubagentRunner({
      parentPorts,
      runTurn: runAgentTurn,
      base: {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        modelId: 'anthropic/claude-haiku-4-5-20251001',
      },
      now: () => 1_000,
    });
    const result = await runner({
      parentAgentRunId: 'run-1',
      instructions: 'summarize the deal',
      allowedToolNames: ['read'],
      inheritedRefIds: ['ref-1'],
      expectedOutput: 'a summary',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.summary).toBe('The deal closes Friday.');
      expect(result.value.resultRefIds).toEqual(['ref-1', 'child-ref-1']);
    }
    expect(childConversationId).not.toBe('conv-1');
    expect(projectedConversations).not.toContain('conv-1');
    expect(childToolNames).toEqual(['read']);
    expect(childToolNames).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(childToolNames).not.toContain('write');
  });

  it('does not expose parentAgentRunId in the model-facing schema', () => {
    const runner = createSubagentRunner({
      parentPorts: buildPorts(),
      base: { agentId: 'agent-1', conversationId: 'conv-1' },
    });
    const toolSet = createSpawnSubagentTool({
      runner,
      parentAgentRunId: 'run-1',
    });
    const spawnTool = toolSet[SPAWN_SUBAGENT_TOOL_NAME] as {
      inputSchema: { safeParse: (value: unknown) => { success: boolean } };
    };
    expect(
      spawnTool.inputSchema.safeParse({
        instructions: 'go',
        allowedToolNames: [],
        parentAgentRunId: 'attacker',
      }).success
    ).toBe(false);
  });

  it('registers spawn_subagent only when enabled', async () => {
    let captured: ModelStepInput | undefined;
    const ports = buildPorts({
      toolRegistry: fakeToolRegistry(['read']),
      modelStepRunner: {
        runModelStep: async (input) => {
          captured = input;
          return {
            uiMessages: [],
            responseMessages: [],
            step: { toolCalls: [], toolResults: [] },
            finishReason: 'stop',
          };
        },
      },
    });
    await runAgentTurn(baseInput(), ports, { enableSubagents: true });
    expect(Object.keys(captured?.tools ?? {})).toContain(SPAWN_SUBAGENT_TOOL_NAME);

    let toolsWithoutSubagents: readonly string[] = [];
    await runAgentTurn(
      baseInput(),
      buildPorts({
        toolRegistry: fakeToolRegistry(['read']),
        modelStepRunner: {
          runModelStep: async (input) => {
            toolsWithoutSubagents = Object.keys(input.tools);
            return {
              uiMessages: [],
              responseMessages: [],
              step: { toolCalls: [], toolResults: [] },
              finishReason: 'stop',
            };
          },
        },
      })
    );
    expect(toolsWithoutSubagents).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });
});

// The `<artifact …>` blocks `promoteArtifacts` scans for are a shape no
// Worksmith prompt ever asks a model to emit, so promotion had no reachable
// trigger at all. Finalization therefore also asks the port to promote what the
// run demonstrably DID produce — the files its own durable footprints record.
describe('artifact promotion wiring', () => {
  it('asks the port to promote the run outputs exactly once per finalized turn', async () => {
    const calls: Array<{ readonly agentRunId: string; readonly taskId?: string }> = [];
    const ports = buildPorts({
      artifactPromotion: {
        policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
        promote: async () => ({ ok: true, value: undefined }),
        promoteRunOutputs: async (input) => {
          calls.push({
            agentRunId: input.agentRunId,
            ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
          });
          return { ok: true, value: { promoted: 1, unchanged: 0, skipped: 0 } };
        },
      },
    });

    const result = await runAgentTurn(baseInput({ taskId: 'task-1' }), ports);

    expect(result.ok).toBe(true);
    expect(calls).toEqual([{ agentRunId: 'run-1', taskId: 'task-1' }]);
  });

  it('keeps a failed promotion out of the run outcome', async () => {
    const warnings: string[] = [];
    const ports = buildPorts({
      logger: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
      artifactPromotion: {
        policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
        promote: async () => ({ ok: true, value: undefined }),
        promoteRunOutputs: async () => {
          throw new Error('durable store unavailable');
        },
      },
    });

    const result = await runAgentTurn(baseInput(), ports);

    expect(result.ok).toBe(true);
    expect(warnings).toContain('artifactPromotion.promoteRunOutputs failed');
  });
});
