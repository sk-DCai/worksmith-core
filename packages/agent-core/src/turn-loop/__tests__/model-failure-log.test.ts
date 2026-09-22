import { APICallError, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import {
  formatProviderStreamDiagnostic,
  isProviderStreamDiagnostic,
  MAX_PROVIDER_STREAM_LINE_CHARS,
  PROVIDER_STREAM_DIAGNOSTIC_MESSAGE,
  type ProviderStreamDiagnostic,
  redactProviderErrorMessage,
} from '../model-failure-log.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { Logger, ModelStepInput, ModelStepRunner, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'anthropic/claude-test';

/** Every logger call, so a test can prove the R21 line fired exactly once. */
function recordingLogger(): Logger & {
  readonly lines: readonly ProviderStreamDiagnostic[];
  readonly others: readonly string[];
} {
  const lines: ProviderStreamDiagnostic[] = [];
  const others: string[] = [];
  const record = (message: string, context?: Readonly<Record<string, unknown>>) => {
    if (message === PROVIDER_STREAM_DIAGNOSTIC_MESSAGE && isProviderStreamDiagnostic(context)) {
      lines.push(context);
    } else {
      others.push(message);
    }
  };
  return { lines, others, info: record, warn: record, error: record };
}

function ports(overrides: Partial<RunAgentTurnPorts>): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: { runModelStep: async () => Promise.reject(new Error('unused')) },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'bedrock',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: createInMemoryTurnDurability(),
    toolLifecycle: createInMemoryToolLifecycle(),
    runtimeMetadata: { getRunId: () => 'run-1' },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: createInMemoryCostMeter(),
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'test' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  };
}

const turnInput = {
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'input-1',
  prompt: 'hello',
  hasAttachments: false,
  modelId: MODEL_ID,
  agentRunId: 'run-1',
};

/** A message shaped like the worst a provider could put in one. */
const LEAKY_MESSAGE = [
  'Bedrock rejected the request for ops@example.com;',
  'sent AWS_BEARER_TOKEN_BEDROCK=bedrock-api-key-QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODk',
  'with Authorization: Bearer sk-ant-api03-Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg headers',
  `body ${JSON.stringify({ messages: [{ role: 'user', content: 'my private prompt text' }], error: { type: 'validation_error' } })}`,
  'then AI_TypeValidationError: redactedContent unexpected',
].join(' ');

/** The runner's own scripted transport: the provider stream carries an error chunk. */
function scriptedStreamErrorRunner(error: unknown): ModelStepRunner {
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'error' as const, error },
        ],
      }),
    }),
  });
  return createAiSdkModelStepRunner({ resolveModel: () => model });
}

function apiCallError(statusCode: number, message = 'provider refused'): APICallError {
  return new APICallError({
    message,
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse-stream?key=abc',
    requestBodyValues: { messages: ['private'] },
    statusCode,
    responseHeaders: { authorization: 'Bearer leaked-header-token-1234567890' },
    responseBody: JSON.stringify({ error: { type: 'overloaded_error', message: 'busy' } }),
    data: { error: { type: 'overloaded_error' } },
  });
}

describe('the R21 line: a run that settles outcome_unknown says why, once, redacted', () => {
  it('logs exactly one line for a scripted stream error that settles outcome_unknown', async () => {
    const logger = recordingLogger();
    const durability = createInMemoryTurnDurability();
    const result = await runAgentTurn(
      turnInput,
      ports({
        logger,
        turnDurability: durability,
        modelStepRunner: scriptedStreamErrorRunner(apiCallError(529, LEAKY_MESSAGE)),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(durability.attempts.map((attempt) => attempt.status)).toEqual(['interrupted']);
    expect(logger.lines).toHaveLength(1);
    const [line] = logger.lines;
    expect(line).toMatchObject({
      runId: 'run-1',
      attemptId: durability.attempts[0]?.attemptId,
      providerId: 'bedrock',
      modelId: MODEL_ID,
      errorName: 'AI_APICallError',
      statusCode: 529,
      providerCode: 'overloaded_error',
    });
    const formatted = formatProviderStreamDiagnostic(line as ProviderStreamDiagnostic);
    expect(formatted).toContain('[model-stream] run=run-1 ');
    expect(formatted).toContain(
      ' provider=bedrock model=anthropic/claude-test error=AI_APICallError'
    );
    expect(formatted).toContain(' status=529 code=overloaded_error message="');
    for (const secret of [
      'ops@example.com',
      'bedrock-api-key',
      'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODk',
      'sk-ant-api03',
      'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg',
      'private prompt text',
      'leaked-header-token',
      'key=abc',
    ]) {
      expect(formatted).not.toContain(secret);
    }
    expect(formatted).toContain('redactedContent unexpected');
    expect(formatted.length).toBeLessThanOrEqual(MAX_PROVIDER_STREAM_LINE_CHARS);
  });

  it('does not log the line for a 4xx: that is a typed pre-acceptance refusal with its own surface', async () => {
    const logger = recordingLogger();
    const result = await runAgentTurn(
      turnInput,
      ports({ logger, modelStepRunner: scriptedStreamErrorRunner(apiCallError(400)) })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).not.toBe('model_outcome_unknown');
    expect(logger.lines).toEqual([]);
  });

  it('does not log the line when outcome_unknown came from a refused durable chunk', async () => {
    // `partial` has its own warning (`model attempt interrupted`, cause
    // `durable_chunk_refused`); the R21 line is the residual only.
    const logger = recordingLogger();
    const result = await runAgentTurn(
      turnInput,
      ports({
        logger,
        modelStepRunner: {
          runModelStep: async () => {
            throw new ModelDispatchError('partial', 'durable stream refused a chunk');
          },
        },
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(logger.lines).toEqual([]);
    expect(logger.others).toContain('model attempt interrupted');
  });

  it('lets a failure raised without a cause speak for itself', async () => {
    const logger = recordingLogger();
    await runAgentTurn(
      turnInput,
      ports({
        logger,
        modelStepRunner: {
          runModelStep: async () => {
            throw new ModelDispatchError('unknown', 'managed relay closed the stream');
          },
        },
      })
    );

    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]).toMatchObject({
      errorName: 'ModelDispatchError',
      message: 'managed relay closed the stream',
    });
  });

  it('logs one line per settled attempt: two failed runs, two lines, distinct attempts', async () => {
    const logger = recordingLogger();
    const runner: ModelStepRunner = {
      runModelStep: async () => {
        throw new Error('socket closed by peer');
      },
    };
    for (const runId of ['run-1', 'run-2']) {
      await runAgentTurn(
        { ...turnInput, agentRunId: runId },
        ports({ logger, modelStepRunner: runner, runtimeMetadata: { getRunId: () => runId } })
      );
    }

    expect(logger.lines.map((line) => line.runId)).toEqual(['run-1', 'run-2']);
    expect(new Set(logger.lines.map((line) => line.attemptId)).size).toBe(2);
    expect(logger.lines[0]).toMatchObject({ errorName: 'Error', message: 'socket closed by peer' });
    expect(logger.lines[0]?.statusCode).toBeUndefined();
    expect(logger.lines[0]?.providerCode).toBeUndefined();
  });
});

describe('the runner writes nothing after the terminal error chunk', () => {
  const stepInput: ModelStepInput = {
    runId: 'run-1',
    generation: 0,
    stepIndex: 0,
    attemptId: 'attempt-1',
    provider: { providerId: 'bedrock', modelId: MODEL_ID, keyReference: 'k', options: {} },
    instructions: 'Be concise',
    messages: [{ role: 'user' as const, content: 'Hello' }],
    tools: {},
    maxOutputTokens: 128,
    activeTools: [],
    runtimeContext: { agentId: 'agent-1', userId: 'user-1', conversationId: 'c', taskId: 't' },
    toolsContext: {},
    abortSignal: new AbortController().signal,
  };

  it('absorbs the trailing finish-step so the durable stream never refuses it', async () => {
    // The SDK closes its step after the terminal `error` chunk. A durable writer
    // refuses anything past a terminal, and before R21 that refusal was what the
    // run recorded (`durable_chunk_refused`, certainty `partial`) — the
    // provider's error, the thing worth knowing, was gone.
    const providerError = apiCallError(500, 'Type validation failed');
    const runner = scriptedStreamErrorRunner(providerError);
    const persisted: string[] = [];
    let sawTerminal = false;
    const rejected = runner.runModelStep({
      ...stepInput,
      persistChunk: async (chunk) => {
        if (sawTerminal) throw new Error('AI message chunk lifecycle is invalid: after terminal');
        persisted.push(chunk.type);
        if (chunk.type === 'error') sawTerminal = true;
      },
    });
    await expect(rejected).rejects.toMatchObject({ certainty: 'unknown', cause: providerError });
    expect(persisted.at(-1)).toBe('error');
  });

  it('still reports a refused chunk as partial when the stream itself did not fail', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'hi' },
          ],
        }),
      }),
    });
    const runner = createAiSdkModelStepRunner({ resolveModel: () => model });
    const rejected = runner.runModelStep({
      ...stepInput,
      persistChunk: async (chunk) => {
        if (chunk.type === 'text-delta') throw new Error('SQLITE_BUSY');
      },
    });
    await expect(rejected).rejects.toMatchObject({ certainty: 'partial' });
  });
});

describe('redactProviderErrorMessage', () => {
  it('removes tokens, bearer fragments, addresses and JSON bodies, and keeps the error class', () => {
    const redacted = redactProviderErrorMessage(LEAKY_MESSAGE);
    expect(redacted).not.toMatch(
      /example\.com|bedrock-api-key|QUJDREVG|sk-ant|Zm9vYmFy|private prompt/
    );
    expect(redacted).toContain('AWS_BEARER_TOKEN_BEDROCK=[…]');
    expect(redacted).toContain('Authorization=[…]');
    expect(redacted).toContain('[email]');
    expect(redacted).toContain('{…}');
    expect(redacted).toContain('AI_TypeValidationError: redactedContent unexpected');
    expect(redacted.length).toBeLessThanOrEqual(200);
  });

  it('redacts a bare long token even without a label, and a URL with its query', () => {
    const redacted = redactProviderErrorMessage(
      'refused AKIAIOSFODNN7EXAMPLE at https://api.example.com/v1?api_key=abc123 for InternalServerException'
    );
    expect(redacted).toBe('refused […] at [url] for InternalServerException');
  });

  it('masks a JSON body the provider cut off before its closing brace', () => {
    // An SDK type-validation message quotes the offending value, and a body
    // truncated mid-way has no `}` for the balanced rule to find.
    const redacted = redactProviderErrorMessage(
      'Type validation failed: Value: {"messages":[{"role":"user","content":"my private prompt text'
    );
    expect(redacted).toBe('Type validation failed: Value: {…');
  });

  it('truncates to ~200 characters after redaction', () => {
    const redacted = redactProviderErrorMessage('word '.repeat(100));
    expect(redacted).toHaveLength(200);
    expect(redacted.endsWith('…')).toBe(true);
  });
});

describe('formatProviderStreamDiagnostic', () => {
  it('is one bounded line even with overlong identifiers and no status', () => {
    const formatted = formatProviderStreamDiagnostic({
      runId: 'r'.repeat(128),
      attemptId: 'a'.repeat(128),
      providerId: 'p'.repeat(128),
      modelId: 'm'.repeat(128),
      errorName: 'E'.repeat(48),
      providerCode: 'c'.repeat(48),
      message: 'x'.repeat(200),
    });
    expect(formatted).not.toContain('\n');
    expect(formatted.length).toBeLessThanOrEqual(MAX_PROVIDER_STREAM_LINE_CHARS);
  });

  it('spells an absent status and code as none', () => {
    const formatted = formatProviderStreamDiagnostic({
      runId: 'run-1',
      attemptId: 'attempt-1',
      providerId: 'openai',
      modelId: 'gpt-test',
      errorName: 'TypeError',
      message: 'fetch failed',
    });
    expect(formatted).toBe(
      '[model-stream] run=run-1 attempt=attempt-1 provider=openai model=gpt-test error=TypeError status=none code=none message="fetch failed"'
    );
  });
});
