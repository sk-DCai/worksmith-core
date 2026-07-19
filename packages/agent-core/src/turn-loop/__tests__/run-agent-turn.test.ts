import { type ModelMessage, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { attachToolResultSummarizer } from '../../capability-boundary/tool-evidence.js';
import type { TimelineProjection } from '../../projection/timeline-projection.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  AgentStreamInput,
  AgentStreamResult,
  CostMeter,
  EvidenceCaptureInput,
  EvidenceCapturePort,
  Logger,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  StreamWriter,
  ToolRegistry,
} from '../types.js';

interface ProjectionRecord {
  readonly family: string;
  readonly input: unknown;
  readonly idempotencyKey: string;
}

const MODEL_ROUTING = {
  defaultModelByTask: {
    chat: 'anthropic/claude-haiku-4-5-20251001',
    plan: 'anthropic/claude-haiku-4-5-20251001',
    summary: 'anthropic/claude-haiku-4-5-20251001',
    tool_assist: 'anthropic/claude-haiku-4-5-20251001',
  },
  candidateModelIds: ['openai/gpt-test'],
  capabilitiesByModelId: {
    'anthropic/claude-haiku-4-5-20251001': { image: true, file: true, audio: false },
    'openai/gpt-test': { image: true, file: true, audio: false },
  },
} as const;

function fakeProjection(): TimelineProjection & {
  readonly records: readonly ProjectionRecord[];
} {
  const records: ProjectionRecord[] = [];
  return {
    records,
    writeMessageTimeline: async (input, idempotencyKey) => {
      records.push({ family: 'message_timeline', input, idempotencyKey });
      return { ok: true, value: undefined };
    },
    writeTaskOrProject: async () => ({ ok: true, value: undefined }),
    writeArtifactMetadata: async () => ({ ok: true, value: undefined }),
    writeResultRefMetadata: async () => ({ ok: true, value: undefined }),
    writeApprovalOrInterrupt: async () => ({ ok: true, value: undefined }),
    writeAuditEvent: async () => ({ ok: true, value: undefined }),
    writeDeliveryOutbox: async () => ({ ok: true, value: undefined }),
    writeMemoryMutation: async () => ({ ok: true, value: undefined }),
  };
}

function fakeToolRegistry(toolNames: readonly string[] = []): ToolRegistry {
  return {
    buildTools: async () =>
      Object.fromEntries(
        toolNames.map((name) => [
          name,
          tool({
            description: `noop tool ${name}`,
            inputSchema: z.object({}).strict(),
            execute: async () => ({ ok: true }),
          }),
        ])
      ),
  };
}

interface FakeStreamOptions {
  readonly capture?: (input: AgentStreamInput) => void;
  readonly uiMessages?: readonly UIMessage[];
  readonly stepCount?: number;
  readonly finishReason?: AgentStreamResult['finishReason'];
  readonly totalUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
  readonly throws?: Error;
}

function fakeStreamWriter(options: FakeStreamOptions = {}): StreamWriter {
  return {
    runAgentStream: async (input): Promise<AgentStreamResult> => {
      options.capture?.(input);
      if (options.throws) throw options.throws;
      if (input.prepareStep) {
        await input.prepareStep({
          stepNumber: 0,
          messages: input.messages,
          steps: [],
        });
      }
      if (input.onStepEnd) {
        await input.onStepEnd({ text: 'hello', toolCalls: [], toolResults: [] });
      }
      return {
        uiMessages:
          options.uiMessages ??
          ([
            {
              id: 'asst-1',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Hello!' }],
            } as UIMessage,
          ] as readonly UIMessage[]),
        steps: Array.from({ length: options.stepCount ?? 1 }, () => ({})),
        finishReason: options.finishReason ?? 'stop',
        ...(options.totalUsage ? { totalUsage: options.totalUsage } : {}),
      };
    },
  };
}

function fakeLogger(): Logger & {
  readonly calls: readonly { readonly message: string }[];
} {
  const calls: { message: string }[] = [];
  return {
    calls,
    info: (message) => calls.push({ message }),
    warn: (message) => calls.push({ message }),
    error: (message) => calls.push({ message }),
  };
}

function fakeEvidenceCapture(): EvidenceCapturePort & {
  readonly records: readonly EvidenceCaptureInput[];
} {
  const records: EvidenceCaptureInput[] = [];
  return {
    records,
    upsert: async (input) => {
      records.push(input);
      return { ok: true, value: undefined };
    },
  };
}

function fakeCostMeter(): CostMeter & {
  readonly records: readonly {
    readonly modelId: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  }[];
} {
  const records: {
    modelId: string;
    inputTokens?: number;
    outputTokens?: number;
  }[] = [];
  return {
    records,
    recordModelUsage: async (input) => {
      records.push(input);
    },
  };
}

function buildPorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: overrides.history ?? {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: overrides.toolRegistry ?? fakeToolRegistry(),
    timelineProjection: overrides.timelineProjection ?? fakeProjection(),
    streamWriter: overrides.streamWriter ?? fakeStreamWriter(),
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
      upsert: async () => ({ ok: true, value: undefined }),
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
    costMeter: overrides.costMeter ?? fakeCostMeter(),
    artifactPromotion: overrides.artifactPromotion ?? {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ({ ok: true, value: undefined }),
    },
    logger: overrides.logger ?? fakeLogger(),
    ...(overrides.suspension ? { suspension: overrides.suspension } : {}),
    ...(overrides.evidenceCapture ? { evidenceCapture: overrides.evidenceCapture } : {}),
    ...(overrides.promptBuilder ? { promptBuilder: overrides.promptBuilder } : {}),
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
    prompt: 'Hello there',
    hasAttachments: false,
    modelId: 'anthropic/claude-haiku-4-5-20251001',
    agentRunId: 'run-1',
    ...overrides,
  };
}

describe('runAgentTurn', () => {
  it('runs end-to-end and records projection and cost', async () => {
    let captured: AgentStreamInput | undefined;
    const projection = fakeProjection();
    const costMeter = fakeCostMeter();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        timelineProjection: projection,
        costMeter,
        toolRegistry: fakeToolRegistry(['tool_search', 'tool_load']),
        streamWriter: fakeStreamWriter({
          capture: (input) => {
            captured = input;
          },
          totalUsage: { inputTokens: 123, outputTokens: 45 },
        }),
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.value.cancelled) return;
    expect(result.value.stepCount).toBe(1);
    expect(result.value.projectedAssistantMessageIds).toEqual(['asst-1']);
    expect(captured?.runtimeContext).toMatchObject({
      agentId: 'agent-1',
      conversationId: 'conv-1',
    });
    expect(captured?.toolsContext).toEqual({
      tool_search: captured?.runtimeContext,
      tool_load: captured?.runtimeContext,
    });
    expect(captured?.instructions).toContain('Conversation: conv-1.');
    expect(projection.records).toHaveLength(1);
    expect(costMeter.records).toEqual([
      {
        modelId: 'anthropic/claude-haiku-4-5-20251001',
        agentId: 'agent-1',
        runId: 'run-1',
        usageEventId: 'run-1:msg-in-1:model_usage',
        inputTokens: 123,
        outputTokens: 45,
      },
    ]);
  });

  it('rejects error finish reasons without projecting partial assistant output', async () => {
    const projection = fakeProjection();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        timelineProjection: projection,
        streamWriter: fakeStreamWriter({ finishReason: 'error' }),
      })
    );

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'model_stream_failed' },
    });
    expect(projection.records).toEqual([]);
  });

  it('rejects output truncation without projecting incomplete assistant output', async () => {
    const projection = fakeProjection();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        timelineProjection: projection,
        streamWriter: fakeStreamWriter({ finishReason: 'length' }),
      })
    );

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'output_limit_exceeded' },
    });
    expect(projection.records).toEqual([]);
  });

  it('rejects unresolved tool calls at and below the step limit without projecting completion', async () => {
    const cases = [
      { stepCount: 1, expectedKind: 'model_stream_failed' },
      { stepCount: 2, expectedKind: 'step_limit_exceeded' },
    ] as const;
    for (const { stepCount, expectedKind } of cases) {
      const projection = fakeProjection();
      const result = await runAgentTurn(
        baseInput(),
        buildPorts({
          timelineProjection: projection,
          streamWriter: fakeStreamWriter({ finishReason: 'tool-calls', stepCount }),
        }),
        { maxSteps: 2 }
      );

      expect(result).toMatchObject({
        ok: false,
        error: { kind: expectedKind },
      });
      expect(projection.records).toEqual([]);
    }
  });

  it.each([
    'content-filter',
    'other',
  ] as const)('rejects incomplete %s terminal states without projecting completion', async (finishReason) => {
    const projection = fakeProjection();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        timelineProjection: projection,
        streamWriter: fakeStreamWriter({ finishReason }),
      })
    );

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'model_stream_failed' },
    });
    expect(projection.records).toEqual([]);
  });

  it('returns suspension before classifying tool calls at the exact step cap', async () => {
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        suspension: {
          isSuspended: async () => true,
          getSuspension: async () => ({
            kind: 'approval',
            toolName: 'write_file',
            toolCallId: 'tc-cap',
          }),
        },
        streamWriter: fakeStreamWriter({ finishReason: 'tool-calls', stepCount: 2 }),
      }),
      { maxSteps: 2 }
    );

    expect(result).toMatchObject({
      ok: true,
      value: {
        cancelled: false,
        suspended: true,
        suspension: { toolCallId: 'tc-cap' },
      },
    });
  });

  it.each([
    'error',
    'length',
    'content-filter',
    'other',
    'tool-calls',
  ] as const)('settles usage once for terminal %s results', async (finishReason) => {
    const costMeter = fakeCostMeter();
    await runAgentTurn(
      baseInput(),
      buildPorts({
        costMeter,
        streamWriter: fakeStreamWriter({
          finishReason,
          stepCount: 2,
          totalUsage: { inputTokens: 21, outputTokens: 8 },
        }),
      }),
      { maxSteps: 2 }
    );

    expect(costMeter.records).toEqual([
      {
        modelId: 'anthropic/claude-haiku-4-5-20251001',
        agentId: 'agent-1',
        runId: 'run-1',
        usageEventId: 'run-1:msg-in-1:model_usage',
        inputTokens: 21,
        outputTokens: 8,
      },
    ]);
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects invalid maxSteps %s before streaming', async (maxSteps) => {
    let streamed = false;
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        streamWriter: fakeStreamWriter({
          capture: () => {
            streamed = true;
          },
        }),
      }),
      { maxSteps }
    );

    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'validation' },
    });
    expect(streamed).toBe(false);
  });

  it('captures user and successful tool evidence without private bodies', async () => {
    const evidence = fakeEvidenceCapture();
    const readTool = attachToolResultSummarizer(
      tool({
        description: 'read file',
        inputSchema: z.object({ path: z.string(), content: z.string() }),
        execute: async () => ({
          path: '/workspace/report.md',
          content: 'private body',
          resultRefId: 'rr-1',
        }),
      }),
      (_input, output: unknown) => ({
        title: 'Read report',
        text: 'Read /workspace/report.md; body omitted',
        paths: [
          typeof output === 'object' && output !== null && 'path' in output
            ? String(output.path)
            : 'unknown',
        ],
      })
    );
    const streamWriter: StreamWriter = {
      runAgentStream: async (input) => {
        const readFileTool = input.tools.read_file as unknown as {
          execute: (
            input: { readonly path: string; readonly content: string },
            options: { readonly toolCallId: string }
          ) => Promise<unknown>;
        };
        await readFileTool.execute(
          { path: '/workspace/report.md', content: 'private input' },
          { toolCallId: 'tc-1' }
        );
        return { uiMessages: [], steps: [{}], finishReason: 'stop' };
      },
    };
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        evidenceCapture: evidence,
        toolRegistry: {
          buildTools: async () => ({ read_file: readTool }),
        },
        streamWriter,
      }),
      { now: () => 2_000 }
    );

    expect(result.ok).toBe(true);
    expect(evidence.records.map((record) => record.kind)).toEqual(['message', 'tool_trace']);
    const toolEvidence = evidence.records[1];
    expect(toolEvidence?.text).toContain('body omitted');
    expect(toolEvidence?.text).not.toContain('private body');
    expect(toolEvidence?.sourceRefs).toContainEqual({
      kind: 'result_ref',
      id: 'rr-1',
    });
  });

  it('returns cancellation before and after streaming', async () => {
    let cancelled = true;
    let reason: string | null = 'before';
    const ports = buildPorts({
      cancellation: {
        abortSignal: new AbortController().signal,
        isCancelled: async () => cancelled,
        getReason: async () => reason,
      },
    });
    const before = await runAgentTurn(baseInput(), ports);
    expect(before).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'before' },
    });

    cancelled = false;
    reason = null;
    const after = await runAgentTurn(
      baseInput(),
      buildPorts({
        cancellation: ports.cancellation,
        streamWriter: {
          runAgentStream: async () => {
            cancelled = true;
            reason = 'after';
            return { uiMessages: [], steps: [], finishReason: 'stop' };
          },
        },
      })
    );
    expect(after).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'after' },
    });
  });

  it('treats an aborted signal as authoritative while the cancellation store catches up', async () => {
    const controller = new AbortController();
    controller.abort('signal-reason');
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        cancellation: {
          abortSignal: controller.signal,
          isCancelled: async () => false,
          getReason: async () => null,
        },
      })
    );

    expect(result).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'signal-reason' },
    });
  });

  it('uses an aborted signal in the stream catch path before the store catches up', async () => {
    const controller = new AbortController();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        cancellation: {
          abortSignal: controller.signal,
          isCancelled: async () => false,
          getReason: async () => null,
        },
        streamWriter: {
          runAgentStream: async () => {
            controller.abort(new Error('signal abort'));
            throw new Error('provider aborted');
          },
        },
      })
    );

    expect(result).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'signal abort' },
    });
  });

  it('returns cancellation when an in-flight model call is aborted', async () => {
    const controller = new AbortController();
    let streamStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    const pending = runAgentTurn(
      baseInput(),
      buildPorts({
        cancellation: {
          abortSignal: controller.signal,
          isCancelled: async () => controller.signal.aborted,
          getReason: async () => 'during-model',
        },
        streamWriter: {
          runAgentStream: async (input) =>
            await new Promise((_resolve, reject) => {
              streamStarted?.();
              input.abortSignal.addEventListener('abort', () => reject(input.abortSignal.reason), {
                once: true,
              });
            }),
        },
      })
    );
    await started;
    controller.abort(new Error('during-model'));

    expect(await pending).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'during-model' },
    });
  });

  it('empties active tools when cancellation fires inside prepareStep', async () => {
    let cancelled = false;
    let activeTools: readonly string[] | undefined;
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        cancellation: {
          abortSignal: new AbortController().signal,
          isCancelled: async () => cancelled,
          getReason: async () => 'during-step',
        },
        toolRegistry: fakeToolRegistry(['read', 'write_file']),
        streamWriter: {
          runAgentStream: async (input) => {
            cancelled = true;
            activeTools = (
              await input.prepareStep?.({
                stepNumber: 1,
                messages: input.messages,
                steps: [],
              })
            )?.activeTools;
            return { uiMessages: [], steps: [], finishReason: 'stop' };
          },
        },
      })
    );

    expect(activeTools).toEqual([]);
    expect(result).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'during-step' },
    });
  });

  it('empties active tools once the turn is suspended', async () => {
    let activeTools: readonly string[] | undefined;
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        suspension: {
          isSuspended: async () => true,
          getSuspension: async () => ({
            kind: 'approval',
            toolName: 'write_file',
            toolCallId: 'tc-42',
          }),
        },
        toolRegistry: fakeToolRegistry(['read', 'write_file']),
        streamWriter: {
          runAgentStream: async (input) => {
            activeTools = (
              await input.prepareStep?.({
                stepNumber: 1,
                messages: input.messages,
                steps: [],
              })
            )?.activeTools;
            return { uiMessages: [], steps: [{}], finishReason: 'stop' };
          },
        },
      })
    );
    expect(activeTools).toEqual([]);
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.cancelled) return;
    expect(result.value.suspended).toBe(true);
  });

  it('invokes the tool-step finish hook with reported tool names', async () => {
    const observed: string[][] = [];
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        streamWriter: {
          runAgentStream: async (input) => {
            await input.onStepEnd?.({
              toolCalls: [{ toolName: 'tool_search' }, { toolName: 'tool_load' }],
              toolResults: [],
            });
            return { uiMessages: [], steps: [{}], finishReason: 'stop' };
          },
        },
      }),
      {
        onToolStepFinish: async (names) => {
          observed.push([...names]);
        },
      }
    );

    expect(result.ok).toBe(true);
    expect(observed).toEqual([['tool_search', 'tool_load']]);
  });

  it('returns structured errors for invalid input and port failures', async () => {
    const invalid = await runAgentTurn({ ...baseInput(), agentId: '' }, buildPorts());
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.kind).toBe('validation');

    const historyFailure = await runAgentTurn(
      baseInput(),
      buildPorts({
        history: {
          loadHistory: async () => {
            throw new Error('store offline');
          },
          loadInboundAttachments: async () => [],
        },
      })
    );
    expect(historyFailure.ok).toBe(false);
    if (!historyFailure.ok) {
      expect(historyFailure.error.kind).toBe('history_unavailable');
    }

    const attachmentFailure = await runAgentTurn(
      baseInput({ hasAttachments: true }),
      buildPorts({
        history: {
          loadHistory: async () => [],
          loadInboundAttachments: async () => {
            throw new Error('attachment storage offline');
          },
        },
      })
    );
    expect(attachmentFailure.ok).toBe(false);
    if (!attachmentFailure.ok) {
      expect(attachmentFailure.error.kind).toBe('history_unavailable');
      expect(attachmentFailure.error.message).toContain('attachment storage offline');
    }

    const streamFailure = await runAgentTurn(
      baseInput(),
      buildPorts({ streamWriter: fakeStreamWriter({ throws: new Error('502') }) })
    );
    expect(streamFailure.ok).toBe(false);
    if (!streamFailure.ok) {
      expect(streamFailure.error.kind).toBe('model_stream_failed');
    }

    const toolRegistryFailure = await runAgentTurn(
      baseInput(),
      buildPorts({
        toolRegistry: {
          buildTools: async () => {
            throw new Error('tool registry offline');
          },
        },
      })
    );
    expect(toolRegistryFailure.ok).toBe(false);
    if (!toolRegistryFailure.ok) {
      expect(toolRegistryFailure.error.kind).toBe('tool_registry_failed');
    }
  });

  it('rejects a run id that disagrees with runtime metadata', async () => {
    const result = await runAgentTurn(
      baseInput({ agentRunId: 'boundary-run' }),
      buildPorts({ runtimeMetadata: { getRunId: () => 'runtime-run' } })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('validation');
    expect(result.error.message).toContain('agentRunId');
  });

  it('returns validation when the agent provider fails', async () => {
    const input = { ...baseInput() } as Record<string, unknown>;
    delete input.modelId;
    const result = await runAgentTurn(
      input as RunAgentTurnInput,
      buildPorts({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent store offline');
          },
        },
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('validation');
    expect(result.error.message).toContain('agent store offline');
  });

  it('logs and continues when prompt-context providers fail', async () => {
    const logger = fakeLogger();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        logger,
        skillContext: {
          loadAvailableSkillsContext: async () => {
            throw new Error('skill context offline');
          },
        },
        designSystem: {
          loadDesignSystem: async () => {
            throw new Error('design system offline');
          },
        },
        memoryRead: {
          recallDigest: async () => {
            throw new Error('memory recall offline');
          },
          search: async () => [],
        },
      })
    );

    expect(result.ok).toBe(true);
    expect(logger.calls.map((call) => call.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('skillContext'),
        expect.stringContaining('designSystem'),
        expect.stringContaining('memoryRead'),
      ])
    );
  });

  it('does not fail the turn when evidence capture returns err or throws', async () => {
    const logger = fakeLogger();
    const errResult = await runAgentTurn(
      baseInput(),
      buildPorts({
        logger,
        evidenceCapture: {
          upsert: async () => ({
            ok: false,
            error: { kind: 'evidence_failed', message: 'evidence rejected' },
          }),
        },
      })
    );
    const throwResult = await runAgentTurn(
      baseInput(),
      buildPorts({
        logger,
        evidenceCapture: {
          upsert: async () => {
            throw new Error('evidence store offline');
          },
        },
      })
    );

    expect(errResult.ok).toBe(true);
    expect(throwResult.ok).toBe(true);
    expect(logger.calls.some((call) => call.message.includes('evidenceCapture'))).toBe(true);
  });

  it('skips projection for assistant messages with empty ids', async () => {
    const projection = fakeProjection();
    const logger = fakeLogger();
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        timelineProjection: projection,
        logger,
        streamWriter: fakeStreamWriter({
          uiMessages: [
            {
              id: '',
              role: 'assistant',
              parts: [{ type: 'text', text: 'missing id' }],
            } as UIMessage,
          ],
        }),
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.value.cancelled) return;
    expect(result.value.projectedAssistantMessageIds).toEqual([]);
    expect(projection.records).toEqual([]);
    expect(logger.calls.some((call) => call.message.includes('empty uiMessage.id'))).toBe(true);
  });

  it('falls back to the agent default model', async () => {
    let captured: AgentStreamInput | undefined;
    const input = { ...baseInput() } as Record<string, unknown>;
    delete input.modelId;
    const result = await runAgentTurn(
      input as RunAgentTurnInput,
      buildPorts({
        agent: {
          loadAgentRuntimeConfig: async () => ({
            agentId: 'agent-1',
            defaultModelId: 'openai/gpt-test',
          }),
        },
        streamWriter: fakeStreamWriter({
          capture: (streamInput) => {
            captured = streamInput;
          },
        }),
      })
    );
    expect(result.ok).toBe(true);
    expect(captured?.modelId).toBe('openai/gpt-test');
  });

  it('fails rather than silently streaming unbounded history when compaction fails', async () => {
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        assembleContextHooks: {
          summarizeHistory: async () => {
            throw new Error('summary storage unavailable');
          },
        },
      })
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'model_stream_failed',
        message: 'summary storage unavailable',
      },
    });
  });

  it('supports injected prompts, context compaction, memory, and artifacts', async () => {
    const memoryWrites: string[] = [];
    const artifactTitles: string[] = [];
    let captured: AgentStreamInput | undefined;
    const history: ModelMessage[] = [{ role: 'user', content: 'previous' }];
    const result = await runAgentTurn(
      baseInput({ prompt: 'Remember: use CSV\nCreate the report' }),
      buildPorts({
        history: {
          loadHistory: async () => history,
          loadInboundAttachments: async () => [],
        },
        promptBuilder: { build: ({ conversationId }) => `custom:${conversationId}` },
        assembleContextHooks: {
          compactMessages: (messages) => messages.slice(-1),
        },
        memoryWrite: {
          upsert: async ({ draft }) => {
            memoryWrites.push(draft.content);
            return { ok: true, value: undefined };
          },
        },
        artifactPromotion: {
          policy: {
            evaluate: () => ({ kind: 'promote' }),
          },
          promote: async ({ draft }) => {
            artifactTitles.push(draft.title);
            return { ok: true, value: undefined };
          },
        },
        streamWriter: fakeStreamWriter({
          capture: (input) => {
            captured = input;
          },
          uiMessages: [
            {
              id: 'asst-art',
              role: 'assistant',
              parts: [
                {
                  type: 'text',
                  text: '<artifact identifier="report" type="text/html" title="Report"><h1>Hi</h1></artifact>',
                },
              ],
            } as UIMessage,
          ],
        }),
      })
    );
    expect(result.ok).toBe(true);
    expect(captured?.instructions).toBe('custom:conv-1');
    expect(memoryWrites).toEqual(['use CSV']);
    expect(artifactTitles).toEqual(['Report']);
  });
});
