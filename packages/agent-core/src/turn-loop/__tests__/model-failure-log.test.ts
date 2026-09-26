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
  providerStreamDiagnostic,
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

/**
 * The runner's own scripted transport: the provider stream carries an error
 * chunk, after some model text when `afterText`.
 */
function scriptedStreamErrorRunner(error: unknown, afterText = false): ModelStepRunner {
  const text = [
    { type: 'text-start' as const, id: 'partial' },
    { type: 'text-delta' as const, id: 'partial', delta: 'Working on' },
  ];
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          ...(afterText ? text : []),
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
        modelStepRunner: scriptedStreamErrorRunner(apiCallError(529, LEAKY_MESSAGE), true),
        // A route that is not resend-safe: on own-key Bedrock a transient error
        // after text, with no tool call dispatched, is re-sent (L1-7c).
        providerDescriptor: {
          describe: async ({ modelId }) => ({
            providerId: 'openai',
            modelId,
            keyReference: 'keychain:provider:test',
            options: {},
          }),
        },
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
      providerId: 'openai',
      modelId: MODEL_ID,
      errorName: 'AI_APICallError',
      statusCode: 529,
      providerCode: 'overloaded_error',
    });
    const formatted = formatProviderStreamDiagnostic(line as ProviderStreamDiagnostic);
    expect(formatted).toContain('[model-stream] run=run-1 ');
    expect(formatted).toContain(
      ' provider=openai model=anthropic/claude-test error=AI_APICallError'
    );
    expect(formatted).toContain(' status=529 code=overloaded_error transport=none message="');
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
    // The one outcome this PR changes over a durable writer: before the
    // normaliser absorbed the SDK's trailing finish-step, a 4xx before output
    // settled outcome_unknown as `durable_chunk_refused` and never reached the
    // typed refusal. The 400 fixture's `overloaded_error` code makes the
    // recovery policy retry once, so two refused attempts settle the turn.
    const logger = recordingLogger();
    const durability = createInMemoryTurnDurability();
    const result = await runAgentTurn(
      turnInput,
      ports({
        logger,
        turnDurability: durability,
        modelStepRunner: scriptedStreamErrorRunner(apiCallError(400)),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    expect(durability.attempts.length).toBeGreaterThan(0);
    for (const attempt of durability.attempts) {
      expect(attempt).toMatchObject({
        status: 'interrupted',
        certainty: 'pre_acceptance',
        reason: 'model provider rejected the request before generation',
        billing: { status: 'none' },
      });
    }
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

  it.each([
    [
      'AWS access key id, letters only',
      'auth failed for AKIAABCDEFGHIJKLMNOP on bedrock',
      'auth failed for […] on bedrock',
    ],
    [
      'OpenAI sk- key, letters only',
      'Incorrect API key provided: sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz',
      'Incorrect API key provided: […]',
    ],
    [
      'Composio ak_ key, letters only',
      'Composio refused ak_qZxLmPqRtYuIoPaSdFgHjKl rejected',
      'Composio refused […] rejected',
    ],
    [
      'Composio ask_ key, letters only',
      'Composio refused ask_qZxLmPqRtYuIoPaSdFgHjKl rejected',
      'Composio refused […] rejected',
    ],
    [
      'JWT, letters only',
      'bad token eyJhbGciOiJIUzI.eyJzdWIiOiJhYmMi.SflKxwRJSMeKKFtwo rejected',
      'bad token […] rejected',
    ],
  ])('redacts a %s without a label or a digit', (_shape, raw, expected) => {
    expect(redactProviderErrorMessage(raw)).toBe(expected);
  });

  it('masks a JSON body the provider cut off before its closing brace', () => {
    // An SDK type-validation message quotes the offending value, and a body
    // truncated mid-way has no `}` for the balanced rule to find.
    const redacted = redactProviderErrorMessage(
      'Type validation failed: Value: {"messages":[{"role":"user","content":"my private prompt text'
    );
    expect(redacted).toBe('Type validation failed: Value: {…');
  });

  // PRIV-1 (CL-455): a provider or SDK error can quote a local file path, and
  // this line had no path rule at all.
  it('hides a private path whole, spaces and all, and keeps the words around it', () => {
    expect(
      redactProviderErrorMessage(
        "ENOENT: no such file or directory, open '/Users/jo/Work/Coffee Cart Sales Tracker.xlsx'"
      )
    ).toBe("ENOENT: no such file or directory, open '[REDACTED_PATH]'");
    expect(
      redactProviderErrorMessage('could not attach /Users/jo/My Files/Q3 report.pdf\n  at upload')
    ).toBe('could not attach [REDACTED_PATH] at upload');
  });

  it('truncates to ~200 characters after redaction', () => {
    const redacted = redactProviderErrorMessage('word '.repeat(100));
    expect(redacted).toHaveLength(200);
    expect(redacted.endsWith('…')).toBe(true);
  });
});

describe('formatProviderStreamDiagnostic', () => {
  const REALISTIC_RUN_ID = `runtime-run-${'a'.repeat(32)}`;

  it('keeps the whole 200-char message behind a realistic prefix', () => {
    const message = 'M'.repeat(200);
    const formatted = formatProviderStreamDiagnostic({
      runId: REALISTIC_RUN_ID,
      attemptId: `${REALISTIC_RUN_ID}:step:0:attempt:1`,
      providerId: 'bedrock',
      modelId: 'us.openai.gpt-5.6-sol',
      errorName: 'AI_TypeValidationError',
      statusCode: 500,
      providerCode: 'internal_server_error',
      message,
    });
    expect(formatted.endsWith(`message="${message}"`)).toBe(true);
    expect(formatted).toContain(` attempt=${REALISTIC_RUN_ID}:step:0:attempt:1 `);
    expect(formatted.length).toBeLessThanOrEqual(MAX_PROVIDER_STREAM_LINE_CHARS);
  });

  it('is one bounded line even with 128-char identifiers, which keep head and tail', () => {
    const line = providerStreamDiagnostic({
      runId: `${'r'.repeat(100)}-distinct-suffix-0001`,
      attemptId: 'a'.repeat(128),
      provider: { providerId: 'bedrock', modelId: 'm'.repeat(128) },
      failure: new ModelDispatchError('unknown', 'x'.repeat(200)),
    });
    expect(line.runId).toHaveLength(64);
    expect(line.runId.endsWith('-distinct-suffix-0001')).toBe(true);
    expect(line.runId.startsWith('rrrr')).toBe(true);
    const formatted = formatProviderStreamDiagnostic(line);
    expect(formatted).not.toContain('\n');
    expect(formatted).toContain(' status=none ');
    expect(formatted.length).toBeLessThanOrEqual(MAX_PROVIDER_STREAM_LINE_CHARS);
  });

  // H3's live run left only "status=none code=none" behind a connect timeout,
  // so nobody could tell from the log whether the transport retry saw a
  // network failure. The line now names the transport's own code.
  it('names the transport code of a failure that never reached the provider', () => {
    const line = providerStreamDiagnostic({
      runId: 'run-1',
      attemptId: 'attempt-1',
      provider: { providerId: 'bedrock', modelId: 'm' },
      failure: new ModelDispatchError(
        'unknown',
        'stream failed',
        new APICallError({
          message: 'Cannot connect to API: Connect Timeout Error',
          url: 'https://bedrock-runtime.example',
          requestBodyValues: {},
          cause: Object.assign(new Error('Connect Timeout Error'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        })
      ),
    });
    expect(line.transportCode).toBe('UND_ERR_CONNECT_TIMEOUT');
    expect(formatProviderStreamDiagnostic(line)).toContain(
      ' status=none code=none transport=UND_ERR_CONNECT_TIMEOUT message="'
    );
  });

  it('never prints a code that is not a network errno or an undici code', () => {
    const line = providerStreamDiagnostic({
      runId: 'run-1',
      attemptId: 'attempt-1',
      provider: { providerId: 'bedrock', modelId: 'm' },
      failure: new ModelDispatchError(
        'unknown',
        'stream failed',
        Object.assign(new Error('boom'), { code: 'sk-not-a-code with spaces' })
      ),
    });
    expect(line.transportCode).toBeUndefined();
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
      '[model-stream] run=run-1 attempt=attempt-1 provider=openai model=gpt-test error=TypeError status=none code=none transport=none message="fetch failed"'
    );
  });
});
