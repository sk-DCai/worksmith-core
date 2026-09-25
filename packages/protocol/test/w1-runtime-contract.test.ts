import { describe, expect, it } from 'vitest';
import {
  AI_SDK_7_UI_MESSAGE_CHUNK_TYPES,
  ackRunRequestSchema,
  ackRunResponseSchema,
  boundedPayloadSchema,
  boundedTextSchema,
  channelMap,
  createPublicError,
  createRunStreamEnvelopeLifecycleValidator,
  createRunStreamSubscriptionValidator,
  createSafeAbortChunk,
  createSafeModelErrorChunk,
  createSafeToolInputErrorChunk,
  createSafeToolOutputErrorChunk,
  getRunRequestSchema,
  getRunResponseSchema,
  initialCompactRunStreamState,
  isTransportByteLengthAllowed,
  mapToPublicError,
  mapToSafeChunkErrorText,
  PERSONAL_RUNTIME_PROVIDER_IDS,
  PROVIDER_REGISTRY,
  providerDescriptorSchema,
  providerOptionsSchema,
  publicErrorSchema,
  RUNTIME_LIMITS,
  RunStreamEnvelopeLifecycleValidator,
  runStatusSchema,
  runStreamControlSchema,
  runStreamDeliverySchema,
  runStreamEnvelopeBatchSchema,
  runStreamEnvelopeSchema,
  runStreamLifecycleCheckpointSchema,
  SAFE_CHUNK_ERROR_TEXT,
  safeChunkErrorSchema,
  startRunRequestSchema,
  startRunResponseSchema,
  stopRunRequestSchema,
  stopRunResponseSchema,
  subscribeRunExchangeSchema,
  subscribeRunRequestSchema,
  subscribeRunResponseSchema,
  substrateCursorSchema,
  TRANSCRIPT_LIMITS,
  transitionCompactRunStreamState,
  uiMessageChunkApprovalSuspensionSchema,
  uiMessageChunkLifecyclePrefixSchema,
  uiMessageChunkSchema,
  uiMessageChunkSequenceSchema,
  uiSequenceSchema,
  validateRunStreamDelivery,
} from '../src/index.js';
import { aiSdk7UIMessageChunkConformanceFixtures } from './fixtures/ai-sdk-7-ui-message-chunks.js';

/*
 * The mirror's real guarantees are TYPE-level and live in that fixture module:
 * the chunk-type set, the per-chunk FIELD sets, and — underneath both — that
 * `z.infer` of the mirror is not `any`. All of them pass VACUOUSLY against
 * `any`, which is the state the mirror was actually in, so `MirrorChunkIsNotAny`
 * is the load-bearing one.
 *
 * They are enforced by `tsc -p tsconfig.test.json`, whose `include` compiles the
 * whole `test` directory — no import is needed to keep them live — and not by
 * vitest. The runtime case below pins the behaviour they protect.
 */

/**
 * UI sequences are branded, so a bare `0` is not a `UISequence`. Minting them
 * through the schema is what the production senders do; the tests do the same
 * rather than assert against an unbranded literal.
 */
const uiSequence = (value: number) => uiSequenceSchema.parse(value);

const timestamp = '2026-07-19T12:00:00.000Z';
const provider = {
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4-5',
  options: { temperature: 0.2 },
} as const;
const startRequest = {
  clientRequestId: 'request-1',
  taskId: 'task-1',
  projectId: null,
  inputMessageId: 'message-1',
  content: 'Write the report.',
  provider,
} as const;
const run = {
  runId: 'run-1',
  taskId: 'task-1',
  inputMessageId: 'message-1',
  status: 'running',
  generation: 0,
  lastSequence: null,
  cancelRequested: false,
  createdAt: timestamp,
  updatedAt: timestamp,
} as const;
const error = {
  code: 'runtime_unavailable',
  message: 'The agent runtime is unavailable.',
  retryable: true,
  action: 'retry',
} as const;

describe('W1 bounded runtime primitives', () => {
  it('accepts safe bounded IDs and rejects malformed IDs at every command boundary', () => {
    expect(getRunRequestSchema.safeParse({ runId: 'run:01.H-safe' }).success).toBe(true);
    for (const runId of [
      '',
      '-starts-with-punctuation',
      'contains space',
      'contains\0nul',
      'x'.repeat(RUNTIME_LIMITS.idCharacters + 1),
    ]) {
      expect(getRunRequestSchema.safeParse({ runId }).success).toBe(false);
    }
  });

  it('uses distinct UI sequence and substrate cursor runtime representations', () => {
    expect(uiSequenceSchema.safeParse(0).success).toBe(true);
    expect(uiSequenceSchema.safeParse(Number.MAX_SAFE_INTEGER).success).toBe(true);
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0']) {
      expect(uiSequenceSchema.safeParse(value).success).toBe(false);
    }
    expect(substrateCursorSchema.safeParse('provider:index:0').success).toBe(true);
    expect(substrateCursorSchema.safeParse(0).success).toBe(false);
    expect(uiSequenceSchema.safeParse('provider:index:0').success).toBe(false);
  });

  it('enforces UTF-8 text and serialized payload byte caps at the boundary', () => {
    expect(boundedTextSchema(4).safeParse('éé').success).toBe(true);
    expect(boundedTextSchema(3).safeParse('éé').success).toBe(false);
    expect(boundedTextSchema().safeParse('unsafe\u0007control').success).toBe(false);

    const exactPayload = 'x'.repeat(RUNTIME_LIMITS.payloadBytes - 2);
    const oversizedPayload = `${exactPayload}x`;
    expect(boundedPayloadSchema.safeParse(exactPayload).success).toBe(true);
    expect(boundedPayloadSchema.safeParse(oversizedPayload).success).toBe(false);
    expect(boundedPayloadSchema.safeParse(Number.POSITIVE_INFINITY).success).toBe(false);
    expect(boundedPayloadSchema.safeParse({ value: undefined }).success).toBe(false);
    expect(
      boundedPayloadSchema.safeParse(
        Array.from({ length: RUNTIME_LIMITS.jsonArrayItems + 1 }, () => 0)
      ).success
    ).toBe(false);

    expect(
      providerOptionsSchema.safeParse({ maxOutputTokens: 4_096, temperature: 1 }).success
    ).toBe(true);

    let tooDeep: unknown = 'leaf';
    for (let depth = 0; depth <= RUNTIME_LIMITS.jsonDepth; depth += 1) {
      tooDeep = { nested: tooDeep };
    }
    expect(boundedPayloadSchema.safeParse(tooDeep).success).toBe(false);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(boundedPayloadSchema.safeParse(cycle).success).toBe(false);

    let getterCalls = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'secret', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        throw new Error('sentinel /Users/private sk-secret');
      },
    });
    expect(() => boundedPayloadSchema.safeParse(hostile)).not.toThrow();
    expect(boundedPayloadSchema.safeParse(hostile).success).toBe(false);
    expect(getterCalls).toBe(2);

    let cappedGetterCalls = 0;
    const tooManyKeys = Object.fromEntries(
      Array.from({ length: RUNTIME_LIMITS.jsonObjectKeys + 1 }, (_, index) => [`k${index}`, index])
    );
    Object.defineProperty(tooManyKeys, 'k0', {
      enumerable: true,
      get: () => {
        cappedGetterCalls += 1;
        throw new Error('must not be read after count cap');
      },
    });
    expect(boundedPayloadSchema.safeParse(tooManyKeys).success).toBe(false);
    expect(cappedGetterCalls).toBe(0);

    const tooManyNodes = Array.from({ length: 256 }, () => Array.from({ length: 20 }, () => 0));
    expect(boundedPayloadSchema.safeParse(tooManyNodes).success).toBe(false);
  });

  it('exposes exact raw transport caps for enforcement before deep parsing', () => {
    const boundaries = {
      request: RUNTIME_LIMITS.requestBytes,
      response: RUNTIME_LIMITS.responseBytes,
      chunk: RUNTIME_LIMITS.chunkBytes,
      envelope: RUNTIME_LIMITS.envelopeBytes,
      batch: RUNTIME_LIMITS.replayBatchBytes,
    } as const;
    for (const boundary of Object.keys(boundaries) as (keyof typeof boundaries)[]) {
      const cap = boundaries[boundary];
      expect(isTransportByteLengthAllowed(boundary, cap)).toBe(true);
      expect(isTransportByteLengthAllowed(boundary, cap + 1)).toBe(false);
    }
  });
});

describe('W1 provider authority and run command schemas', () => {
  it('accepts five attachment handles on start and refuses a sixth', () => {
    const handles = Array.from(
      { length: TRANSCRIPT_LIMITS.attachmentsPerMessage },
      (_unused, index) => `${String(index)}${'h'.repeat(31)}`
    );
    expect(
      startRunRequestSchema.parse({ ...startRequest, attachmentHandles: handles }).attachmentHandles
    ).toEqual(handles);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        attachmentHandles: [...handles, `x${'h'.repeat(31)}`],
      }).success
    ).toBe(false);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        attachmentHandles: ['/private/selected/super-secret-notes.txt'],
      }).success
    ).toBe(false);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        attachmentHandles: [handles[0], handles[0]],
      }).success
    ).toBe(false);
  });

  it('never accepts key references or other trusted fields from start-run callers', () => {
    // W1's startRequest omits agentId; the schema fills the built-in assistant so
    // a pre-W5 caller round-trips to the same run with the default identity added.
    // M13b likewise fills `acknowledgeSensitiveContent: false` — the credential
    // gate fails toward warning, so omitting the flag can never suppress it.
    expect(startRunRequestSchema.parse(startRequest)).toEqual({
      ...startRequest,
      agentId: 'assistant',
      acknowledgeSensitiveContent: false,
    });
    for (const injection of [
      { keyReference: 'keychain:provider:secret' },
      { resolvedRoot: '/private/workspace' },
      { deliveryKey: 'trusted-delivery-key' },
      { substrateCursor: 'provider:index:2' },
      { apiKey: 'raw-secret' },
    ]) {
      expect(startRunRequestSchema.safeParse({ ...startRequest, ...injection }).success).toBe(
        false
      );
    }
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: { ...provider, keyReference: 'keychain:provider:secret' },
      }).success
    ).toBe(false);
  });

  it('applies the built-in assistant when a start-run request omits agentId', () => {
    // W1 semantics are locked: an omitted agentId is exactly the prior behaviour.
    expect(startRunRequestSchema.parse(startRequest).agentId).toBe('assistant');
  });

  it('carries a renderer-selected agent identity when one is supplied', () => {
    const parsed = startRunRequestSchema.parse({ ...startRequest, agentId: 'agent-finance' });
    expect(parsed.agentId).toBe('agent-finance');
  });

  it('rejects a malformed agent identity on a start-run request', () => {
    for (const agentId of ['', '-leading-punctuation', 'has space', 'a'.repeat(129)]) {
      expect(startRunRequestSchema.safeParse({ ...startRequest, agentId }).success).toBe(false);
    }
  });

  it('validates trusted execution descriptors separately from renderer selections', () => {
    expect(
      providerDescriptorSchema.safeParse({
        ...provider,
        keyReference: 'keychain:provider:018f47a8-7b6e-7c35-9a2d-6f8e4c1b0d93',
      }).success
    ).toBe(true);
    expect(providerDescriptorSchema.safeParse({ ...provider, keyReference: null }).success).toBe(
      false
    );
    expect(
      providerDescriptorSchema.safeParse({ ...provider, keyReference: 'sk-raw-secret' }).success
    ).toBe(false);
    expect(providerDescriptorSchema.safeParse({ ...provider }).success).toBe(false);
  });

  it('allows only reviewed non-secret options for each provider family', () => {
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: { ...provider, options: { reasoningBudgetTokens: 8_000 } },
      }).success
    ).toBe(true);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: {
          providerId: 'openai',
          modelId: 'gpt-5',
          options: { reasoningEffort: 'high', parallelToolCalls: true },
        },
      }).success
    ).toBe(true);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: { providerId: 'ollama', modelId: 'llama3.2', options: { seed: 42 } },
      }).success
    ).toBe(true);
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: { ...provider, options: { reasoningEffort: 'high' } },
      }).success
    ).toBe(false);

    for (const options of [
      { apiKey: 'sk-secret' },
      { token: 'secret' },
      { auth: { bearer: 'secret' } },
      { headers: { Authorization: 'Bearer secret' } },
      { baseURL: 'https://user:secret@example.com/v1' },
      { endpoint: 'https://example.com/v1?token=secret' },
    ]) {
      expect(
        startRunRequestSchema.safeParse({ ...startRequest, provider: { ...provider, options } })
          .success
      ).toBe(false);
    }
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        provider: { ...provider, modelId: 'https://user:secret@example.com/model' },
      }).success
    ).toBe(false);
    expect(new Set(PROVIDER_REGISTRY.map(({ id }) => id))).toEqual(
      new Set(PERSONAL_RUNTIME_PROVIDER_IDS)
    );
  });

  it.each([
    ['start', startRunRequestSchema, startRequest],
    ['get', getRunRequestSchema, { runId: 'run-1' }],
    ['stop', stopRunRequestSchema, { runId: 'run-1', clientRequestId: 'stop-1' }],
    ['subscribe', subscribeRunRequestSchema, { runId: 'run-1', afterSequence: null }],
    [
      'acknowledge',
      ackRunRequestSchema,
      { runId: 'run-1', subscriptionId: 'subscription-1', throughSequence: 0 },
    ],
  ] as const)('rejects unknown keys on %s requests', (_name, schema, value) => {
    expect(schema.safeParse({ ...value, unknown: true }).success).toBe(false);
  });

  it('rejects unsafe, negative, and substrate-shaped public sequence values', () => {
    for (const afterSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, 'provider:index:1']) {
      expect(subscribeRunRequestSchema.safeParse({ runId: 'run-1', afterSequence }).success).toBe(
        false
      );
    }
    for (const throughSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(
        ackRunRequestSchema.safeParse({
          runId: 'run-1',
          subscriptionId: 'subscription-1',
          throughSequence,
        }).success
      ).toBe(false);
    }
  });

  it('exposes the complete locked run status vocabulary', () => {
    for (const status of [
      'queued',
      'running',
      'waiting_for_approval',
      'reconciling',
      'outcome_unknown',
      'completed',
      'failed',
      'cancelled',
    ]) {
      expect(runStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(runStatusSchema.safeParse('canceled').success).toBe(false);
  });
});

describe('W1 strict AI SDK 7 UI chunk mirror', () => {
  /**
   * The mirror's real guarantees are type-level and live in
   * ./fixtures/ai-sdk-7-ui-message-chunks.ts: the chunk-type set, the per-chunk
   * FIELD sets, and — underneath both — that `z.infer` of the mirror is not
   * `any`. Every one of those assertions passes vacuously against `any`, which
   * is the state the mirror was actually in, so `MirrorChunkIsNotAny` is the
   * load-bearing one.
   *
   * They are enforced by `tsc -p tsconfig.test.json` (see the package's
   * `typecheck` script), not by vitest. This case exists so the runtime suite
   * fails too if that file stops being compiled at all — importing the guard
   * types is what keeps them wired to the build.
   */
  /**
   * A runtime companion to `MirrorChunkIsNotAny`. If the mirror's inferred type
   * collapses to `any` again, `.strict()` is usually the first thing to go
   * silent, so this pins the behaviour the type guard protects: an unknown
   * field on a known chunk is REJECTED, never stripped.
   */
  it('rejects an unknown field on a known chunk rather than stripping it', () => {
    const drifted = { type: 'text-start', id: 'text-1', vendorAddedField: 'surprise' };
    expect(uiMessageChunkSchema.safeParse(drifted).success).toBe(false);
  });

  // "every union member" is enforced against the *installed* SDK by the type-level
  // drift guard in ./fixtures/ai-sdk-7-ui-message-chunks.ts (typecheck, not runtime);
  // this case only proves the mirror schema accepts each reviewed fixture.
  it('accepts one conformance fixture for every supported ai@7.0.113 union member', () => {
    for (const chunk of aiSdk7UIMessageChunkConformanceFixtures) {
      expect(uiMessageChunkSchema.safeParse(chunk).success, chunk.type).toBe(true);
    }
    const fixtureTypes = aiSdk7UIMessageChunkConformanceFixtures.map(({ type }) =>
      type.startsWith('data-') ? 'data-*' : type
    );
    expect(new Set(fixtureTypes)).toEqual(new Set(AI_SDK_7_UI_MESSAGE_CHUNK_TYPES));
  });

  it('retains reviewed approval fields and rejects unsupported rollback chunks', () => {
    const approval = aiSdk7UIMessageChunkConformanceFixtures.find(
      (chunk) => chunk.type === 'tool-approval-request'
    );
    expect(uiMessageChunkSchema.parse(approval)).toEqual(approval);
    expect(uiMessageChunkSchema.safeParse({ type: 'reset-step' }).success).toBe(false);
    expect(
      uiMessageChunkSchema.safeParse({ ...approval, approvalDescriptor: new Date() }).success
    ).toBe(false);
    expect(
      uiMessageChunkSchema.safeParse({ ...approval, inputSchemaInput: { bad: undefined } }).success
    ).toBe(false);
  });

  it.each([
    { type: 'start', messageId: 'assistant-message-1' },
    { type: 'start-step' },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: 'Hello' },
    { type: 'text-end', id: 'text-1' },
    { type: 'reasoning-start', id: 'reasoning-1' },
    { type: 'reasoning-delta', id: 'reasoning-1', delta: 'Checking…' },
    { type: 'reasoning-end', id: 'reasoning-1' },
    { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'read_file' },
    { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '{"path":' },
    {
      type: 'tool-input-available',
      toolCallId: 'call-1',
      toolName: 'read_file',
      input: { path: 'notes.md' },
      dynamic: true,
      title: 'Read notes',
    },
    { type: 'tool-output-available', toolCallId: 'call-1', output: { text: 'hello' } },
    {
      type: 'tool-output-error',
      toolCallId: 'call-1',
      errorText: SAFE_CHUNK_ERROR_TEXT.toolOutput,
    },
    { type: 'tool-output-denied', toolCallId: 'call-1' },
    { type: 'finish-step' },
    { type: 'error', errorText: SAFE_CHUNK_ERROR_TEXT.model },
    { type: 'abort', reason: SAFE_CHUNK_ERROR_TEXT.abort },
    { type: 'finish', finishReason: 'stop' },
  ])('accepts supported strict chunk $type', (chunk) => {
    expect(uiMessageChunkSchema.safeParse(chunk).success).toBe(true);
  });

  it.each([
    { type: 'unknown' },
    { type: 'text-delta', delta: 'missing id' },
    { type: 'text-start', id: 'text-1', extra: true },
    { type: 'reasoning-delta', id: 'bad id', delta: 'unsafe ID' },
    { type: 'tool-input-start', toolCallId: 'call-1' },
    { type: 'tool-output-available', output: {} },
    { type: 'tool-output-error', toolCallId: 'call-1', errorText: '', stack: 'secret' },
    { type: 'abort', reason: '', cause: 'secret' },
    { type: 'finish', finishReason: 'cancelled' },
    { type: 'file', url: 'file:///private/secret', mediaType: 'text/plain' },
  ])('rejects malformed or unsupported chunk %#', (chunk) => {
    expect(uiMessageChunkSchema.safeParse(chunk).success).toBe(false);
  });

  it('rejects payloads and deltas over their byte caps', () => {
    expect(
      uiMessageChunkSchema.safeParse({
        type: 'text-delta',
        id: 'text-1',
        delta: 'x'.repeat(RUNTIME_LIMITS.textBytes + 1),
      }).success
    ).toBe(false);
    expect(
      uiMessageChunkSchema.safeParse({
        type: 'tool-output-available',
        toolCallId: 'call-1',
        output: 'x'.repeat(RUNTIME_LIMITS.payloadBytes),
      }).success
    ).toBe(false);
  });

  it('maps arbitrary model/tool failures to fixed non-reflective chunk messages', () => {
    const sentinel = new Error('sk-secret at /Users/private/source.ts\nstack');
    for (const kind of ['model', 'toolInput', 'toolOutput', 'abort'] as const) {
      const safeText = mapToSafeChunkErrorText(kind, sentinel);
      expect(safeText).not.toContain('secret');
      expect(safeText).not.toContain('/Users');
      expect(safeText).not.toContain('stack');
    }
    expect(
      uiMessageChunkSchema.safeParse({ type: 'error', errorText: sentinel.message }).success
    ).toBe(false);
    expect(
      uiMessageChunkSchema.safeParse({
        type: 'tool-output-error',
        toolCallId: 'call-1',
        errorText: sentinel.message,
      }).success
    ).toBe(false);
  });

  it('constructs and validates every canonical safe chunk error without reflecting causes', () => {
    const sentinel = new Error('sk-secret at /Users/private/source.ts\nstack');
    const chunks = [
      createSafeModelErrorChunk(sentinel),
      createSafeToolInputErrorChunk(
        { toolCallId: 'call-1', toolName: 'read_file', input: { path: 'notes.md' } },
        sentinel
      ),
      createSafeToolOutputErrorChunk({ toolCallId: 'call-1' }, sentinel),
      createSafeAbortChunk(sentinel),
    ];
    for (const chunk of chunks) {
      expect(safeChunkErrorSchema.safeParse(chunk).success).toBe(true);
      expect(JSON.stringify(chunk)).not.toContain('secret');
      expect(JSON.stringify(chunk)).not.toContain('/Users');
    }
  });

  it('validates a complete text/reasoning/tool lifecycle', () => {
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start', messageId: 'message-1' },
        { type: 'start-step' },
        { type: 'reasoning-start', id: 'reasoning-1' },
        { type: 'reasoning-delta', id: 'reasoning-1', delta: 'Inspecting' },
        { type: 'reasoning-end', id: 'reasoning-1' },
        { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'read_file' },
        { type: 'tool-input-delta', toolCallId: 'call-1', inputTextDelta: '{}' },
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'read_file',
          input: {},
        },
        { type: 'tool-output-available', toolCallId: 'call-1', output: { ok: true } },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'Done' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ]).success
    ).toBe(true);
  });

  it('normalizes multiple agent-core generations into one lifecycle with sequential steps', () => {
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start', messageId: 'message-1' },
        { type: 'start-step' },
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'read_file',
          input: {},
        },
        {
          type: 'tool-output-available',
          toolCallId: 'call-1',
          output: { partial: true },
          preliminary: true,
        },
        { type: 'tool-output-available', toolCallId: 'call-1', output: { ok: true } },
        { type: 'finish-step' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ]).success
    ).toBe(true);
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start' },
        { type: 'start-step' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'tool-calls' },
      ]).success
    ).toBe(false);
  });

  /**
   * D-63 supersedes W1's one-message-per-run rule. A turn is a conversation —
   * one message per model step that produced content — so a run stream carries
   * several message lifecycles, each opened by its own `start` once the previous
   * message's step has closed. Nothing about the RUN's terminality moved: the
   * intermediate `finish(tool-calls)` above is still refused, so only a real
   * terminal chunk ends the sequence.
   */
  it('carries one message lifecycle per step, sealed by the next message s start', () => {
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start', messageId: 'assistant-message-1' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'read_file',
          input: {},
        },
        { type: 'tool-output-available', toolCallId: 'call-1', output: { ok: true } },
        { type: 'finish-step' },
        { type: 'start', messageId: 'assistant-message-2' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-2' },
        { type: 'text-end', id: 'text-2' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ]).success
    ).toBe(true);
    // A message may only open when the previous one is CLOSED: mid-step, mid-part
    // and mid-tool starts are all still broken streams.
    for (const unfinished of [
      [{ type: 'start' }, { type: 'start-step' }, { type: 'start', messageId: 'm2' }],
      [
        { type: 'start' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-1' },
        { type: 'finish-step' },
        { type: 'start', messageId: 'm2' },
      ],
    ]) {
      expect(uiMessageChunkLifecyclePrefixSchema.safeParse(unfinished).success).toBe(false);
    }
  });

  it('permits typed approval suspension but rejects unclosed approval/tool states at finish', () => {
    const suspension = [
      { type: 'start' },
      { type: 'start-step' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'write_file',
        input: { path: 'report.md' },
      },
      { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'call-1' },
    ] as const;
    expect(uiMessageChunkApprovalSuspensionSchema.safeParse(suspension).success).toBe(true);
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        ...suspension,
        { type: 'finish-step' },
        { type: 'finish' },
      ]).success
    ).toBe(false);
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        ...suspension,
        { type: 'tool-approval-response', approvalId: 'approval-1', approved: false },
        { type: 'tool-output-denied', toolCallId: 'call-1' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ]).success
    ).toBe(true);
  });

  it('keeps a step suspendable while ANY of its approvals is unanswered (F-62)', () => {
    // Fixture shape copied from what production emitted, not from the SDK types:
    // slot dev-f62, run runtime-run-d106b66e5984ef6822971cce60e2583f — one model
    // step raising two `shell.run` calls, its two approval requests written to
    // `runtime_stream_events` back to back (the first card's request, then the
    // second's), and the first card's response appended later by the resolution
    // transaction. The second suspension's status envelope therefore follows a
    // RESPONSE, which the old adjacency rule ("suspension must end with a
    // request") rejected — the run died `outcome_unknown` with the approved
    // sibling already executed.
    const twoCallStep = [
      { type: 'start' },
      { type: 'start-step' },
      {
        type: 'tool-input-available',
        toolCallId: 'tooluse_first',
        toolName: 'shell.run',
        input: { command: 'git', args: ['branch', '--list'] },
      },
      { type: 'tool-approval-request', approvalId: 'aitxt-first', toolCallId: 'tooluse_first' },
      {
        type: 'tool-input-available',
        toolCallId: 'tooluse_second',
        toolName: 'shell.run',
        input: { command: 'git', args: ['status', '--short'] },
      },
      { type: 'tool-approval-request', approvalId: 'aitxt-second', toolCallId: 'tooluse_second' },
    ] as const;
    // First card: the request is the last chunk, as it always was.
    expect(uiMessageChunkApprovalSuspensionSchema.safeParse(twoCallStep).success).toBe(true);
    // Second card: the first answer has been appended since, so the sequence no
    // longer ends with a request — and the second question is still owed.
    const afterFirstAnswer = [
      ...twoCallStep,
      { type: 'tool-approval-response', approvalId: 'aitxt-first', approved: true },
    ] as const;
    expect(uiMessageChunkApprovalSuspensionSchema.safeParse(afterFirstAnswer).success).toBe(true);
    // Both answered: nothing is outstanding, so nothing may claim to be waiting.
    expect(
      uiMessageChunkApprovalSuspensionSchema.safeParse([
        ...afterFirstAnswer,
        { type: 'tool-approval-response', approvalId: 'aitxt-second', approved: true },
      ]).success
    ).toBe(false);
    // And a step that never asked still cannot claim to be waiting.
    expect(
      uiMessageChunkApprovalSuspensionSchema.safeParse([
        { type: 'start' },
        { type: 'start-step' },
        {
          type: 'tool-input-available',
          toolCallId: 'tooluse_first',
          toolName: 'shell.run',
          input: {},
        },
      ]).success
    ).toBe(false);
  });

  it('allows abort and error to truncate an in-flight step while finish may not', () => {
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-1' },
        { type: 'abort', reason: SAFE_CHUNK_ERROR_TEXT.abort },
      ]).success
    ).toBe(true);
    expect(
      uiMessageChunkSequenceSchema.safeParse([
        { type: 'start' },
        { type: 'start-step' },
        { type: 'error', errorText: SAFE_CHUNK_ERROR_TEXT.model },
      ]).success
    ).toBe(true);
  });

  it.each([
    [
      [
        { type: 'start' },
        { type: 'text-delta', id: 'text-1', delta: 'before start' },
        { type: 'finish' },
      ],
    ],
    [
      [
        { type: 'start' },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-start', id: 'text-1' },
        { type: 'abort' },
      ],
    ],
    [
      [
        { type: 'start' },
        { type: 'tool-output-available', toolCallId: 'call-1', output: {} },
        { type: 'finish' },
      ],
    ],
    [[{ type: 'start' }, { type: 'start-step' }, { type: 'finish' }]],
    [[{ type: 'start' }, { type: 'finish' }, { type: 'text-start', id: 'late' }]],
    [[{ type: 'start' }]],
  ])('rejects invalid lifecycle sequence %#', (chunks) => {
    expect(uiMessageChunkSequenceSchema.safeParse(chunks).success).toBe(false);
  });
});

describe('W1 sequenced stream envelopes', () => {
  it('accepts strict append, reset, and terminal operations', () => {
    expect(
      runStreamEnvelopeSchema.safeParse({
        runId: 'run-1',
        sequence: 0,
        generation: 0,
        op: 'append',
        chunk: { type: 'start', messageId: 'message-1' },
      }).success
    ).toBe(true);
    expect(
      runStreamEnvelopeSchema.safeParse({
        runId: 'run-1',
        sequence: 12,
        generation: 1,
        op: 'reset',
        reason: 'lease_expired',
      }).success
    ).toBe(true);
    expect(
      runStreamEnvelopeSchema.safeParse({
        runId: 'run-1',
        sequence: 20,
        generation: 1,
        op: 'terminal',
        status: 'cancelled',
      }).success
    ).toBe(true);
  });

  it.each([
    { runId: 'run-1', sequence: -1, generation: 0, op: 'reset', reason: 'retry' },
    {
      runId: 'run-1',
      sequence: Number.MAX_SAFE_INTEGER + 1,
      generation: 0,
      op: 'reset',
      reason: 'lease_expired',
    },
    { runId: 'run-1', sequence: 0, generation: -1, op: 'reset', reason: 'lease_expired' },
    { runId: 'run-1', sequence: 0, generation: 0, op: 'reset', reason: 'retry' },
    {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'append',
      chunk: { type: 'text-delta', delta: 'missing id' },
    },
    {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'terminal',
      status: 'failed',
    },
    {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'terminal',
      status: 'completed',
      error,
    },
    {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'terminal',
      status: 'running',
    },
    {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'reset',
      reason: 'lease_expired',
      substrateCursor: 'provider:index:1',
    },
  ])('rejects malformed envelope %#', (envelope) => {
    expect(runStreamEnvelopeSchema.safeParse(envelope).success).toBe(false);
  });

  it('accepts only contiguous, one-run batches with generation changes at reset', () => {
    const valid = [
      {
        runId: 'run-1',
        sequence: 4,
        generation: 0,
        op: 'append',
        chunk: { type: 'finish', finishReason: 'error' },
      },
      {
        runId: 'run-1',
        sequence: 5,
        generation: 1,
        op: 'reset',
        reason: 'provider_retry',
      },
      {
        runId: 'run-1',
        sequence: 6,
        generation: 1,
        op: 'append',
        chunk: { type: 'start', messageId: 'message-retry' },
      },
    ] as const;
    expect(runStreamEnvelopeBatchSchema.safeParse(valid).success).toBe(true);
    expect(
      runStreamEnvelopeBatchSchema.safeParse([valid[0], { ...valid[1], sequence: 6 }]).success
    ).toBe(false);
    expect(
      runStreamEnvelopeBatchSchema.safeParse([valid[0], { ...valid[1], runId: 'run-2' }]).success
    ).toBe(false);
    expect(
      runStreamEnvelopeBatchSchema.safeParse([valid[0], { ...valid[1], generation: 0 }]).success
    ).toBe(false);
    expect(
      runStreamEnvelopeBatchSchema.safeParse([
        valid[0],
        {
          runId: 'run-1',
          sequence: 5,
          generation: 1,
          op: 'append',
          chunk: { type: 'finish' },
        },
      ]).success
    ).toBe(false);
  });

  it('statefully rejects premature terminal, post-finish chunks, and post-terminal reset', () => {
    const validator = createRunStreamEnvelopeLifecycleValidator();
    const append = (sequence: number, chunk: unknown) => ({
      runId: 'run-1',
      sequence,
      generation: 0,
      op: 'append',
      chunk,
    });
    expect(
      validator.acceptBatch([
        append(0, { type: 'start', messageId: 'message-1' }),
        append(1, { type: 'start-step' }),
        append(2, { type: 'text-start', id: 'text-1' }),
      ]).success
    ).toBe(true);
    expect(
      validator.accept({
        runId: 'run-1',
        sequence: 3,
        generation: 0,
        op: 'terminal',
        status: 'completed',
      }).success
    ).toBe(false);
    expect(validator.snapshot().lastSequence).toBe(2);
    expect(
      validator.acceptBatch([
        append(3, { type: 'text-delta', id: 'text-1', delta: 'Done' }),
        append(4, { type: 'text-end', id: 'text-1' }),
        append(5, { type: 'finish-step' }),
        append(6, { type: 'finish', finishReason: 'stop' }),
      ]).success
    ).toBe(true);
    expect(validator.accept(append(7, { type: 'text-start', id: 'late' })).success).toBe(false);
    expect(
      validator.accept({
        runId: 'run-1',
        sequence: 7,
        generation: 0,
        op: 'terminal',
        status: 'completed',
      }).success
    ).toBe(true);
    expect(
      validator.accept({
        runId: 'run-1',
        sequence: 8,
        generation: 1,
        op: 'reset',
        reason: 'stream_rebuild',
      }).success
    ).toBe(false);
  });

  it('admits a second waiting_for_approval for the sibling of an answered card (F-62)', () => {
    // The envelope sequence production actually wrote, in order, for slot dev-f62
    // run runtime-run-721af87b3872e195a43af2e7349d2bad: two gated `shell.run`
    // calls in one model step, carded one at a time. The second `waiting` status
    // (index 9) is the one the old adjacency rule rejected — its immediately
    // preceding append is the FIRST card's response, not the second's request —
    // which made the atomic commit throw and the run settle `outcome_unknown`.
    const envelopes = [
      { op: 'append', chunk: { type: 'start' } },
      { op: 'append', chunk: { type: 'start-step' } },
      {
        op: 'append',
        chunk: {
          type: 'tool-input-available',
          toolCallId: 'tooluse_first',
          toolName: 'shell.run',
          input: { command: 'git', args: ['branch', '--list'] },
        },
      },
      {
        op: 'append',
        chunk: {
          type: 'tool-approval-request',
          approvalId: 'aitxt-first',
          toolCallId: 'tooluse_first',
        },
      },
      {
        op: 'append',
        chunk: {
          type: 'tool-input-available',
          toolCallId: 'tooluse_second',
          toolName: 'shell.run',
          input: { command: 'git', args: ['status', '--short'] },
        },
      },
      {
        op: 'append',
        chunk: {
          type: 'tool-approval-request',
          approvalId: 'aitxt-second',
          toolCallId: 'tooluse_second',
        },
      },
      { op: 'status', status: 'waiting_for_approval' },
      {
        op: 'append',
        chunk: { type: 'tool-approval-response', approvalId: 'aitxt-first', approved: true },
      },
      { op: 'status', status: 'queued' },
      { op: 'status', status: 'waiting_for_approval' },
      {
        op: 'append',
        chunk: { type: 'tool-approval-response', approvalId: 'aitxt-second', approved: true },
      },
      { op: 'status', status: 'queued' },
      {
        op: 'append',
        chunk: { type: 'tool-output-available', toolCallId: 'tooluse_first', output: {} },
      },
      {
        op: 'append',
        chunk: { type: 'tool-output-available', toolCallId: 'tooluse_second', output: {} },
      },
      { op: 'append', chunk: { type: 'finish-step' } },
      { op: 'append', chunk: { type: 'finish', finishReason: 'stop' } },
      { op: 'terminal', status: 'completed' },
    ];
    const replay = (upTo: number): readonly boolean[] => {
      const full = createRunStreamEnvelopeLifecycleValidator();
      let compact = initialCompactRunStreamState();
      const results: boolean[] = [];
      for (const [sequence, fields] of envelopes.slice(0, upTo).entries()) {
        const envelope = runStreamEnvelopeSchema.parse({
          runId: 'run-two-cards',
          sequence,
          generation: 0,
          ...fields,
        });
        const fullResult = full.accept(envelope);
        const compactResult = transitionCompactRunStreamState(compact, envelope);
        expect(compactResult.success).toBe(fullResult.success);
        results.push(compactResult.success);
        if (!compactResult.success) break;
        compact = compactResult.state;
      }
      return results;
    };
    expect(replay(envelopes.length).every(Boolean)).toBe(true);
    // The honesty guard the adjacency rule stood in for is intact: once BOTH
    // answers are in, no further envelope may claim the run is waiting.
    const bothAnswered = replay(11);
    expect(bothAnswered.every(Boolean)).toBe(true);
    const full = createRunStreamEnvelopeLifecycleValidator();
    let compact = initialCompactRunStreamState();
    for (const [sequence, fields] of [
      ...envelopes.slice(0, 11),
      { op: 'status', status: 'waiting_for_approval' },
    ].entries()) {
      const envelope = runStreamEnvelopeSchema.parse({
        runId: 'run-two-cards',
        sequence,
        generation: 0,
        ...fields,
      });
      const fullResult = full.accept(envelope);
      const compactResult = transitionCompactRunStreamState(compact, envelope);
      expect(compactResult.success).toBe(fullResult.success);
      if (!compactResult.success) {
        expect(sequence).toBe(11);
        expect(compactResult.reason).toMatch(/outstanding/iu);
        break;
      }
      compact = compactResult.state;
    }
  });

  it('lets cancellation terminate an outstanding approval in both stream validators', () => {
    const envelopes = [
      { op: 'append', chunk: { type: 'start' } },
      { op: 'append', chunk: { type: 'start-step' } },
      {
        op: 'append',
        chunk: {
          type: 'tool-input-available',
          toolCallId: 'tool-1',
          toolName: 'write_file',
          input: {},
        },
      },
      {
        op: 'append',
        chunk: {
          type: 'tool-approval-request',
          approvalId: 'approval-1',
          toolCallId: 'tool-1',
        },
      },
      { op: 'status', status: 'waiting_for_approval' },
      { op: 'append', chunk: createSafeAbortChunk(new Error('run cancelled')) },
      { op: 'terminal', status: 'cancelled' },
    ] as const;
    const full = createRunStreamEnvelopeLifecycleValidator();
    let compact = initialCompactRunStreamState();

    for (const [sequence, fields] of envelopes.entries()) {
      const envelope = runStreamEnvelopeSchema.parse({
        runId: 'run-cancelled-approval',
        sequence,
        generation: 0,
        ...fields,
      });
      const fullResult = full.accept(envelope);
      const compactResult = transitionCompactRunStreamState(compact, envelope);
      expect(fullResult.success).toBe(true);
      expect(compactResult.success).toBe(true);
      if (compactResult.success) compact = compactResult.state;
    }

    expect(compact).toMatchObject({ status: 'cancelled', runTerminal: true });
  });

  it('keeps the compact durable automaton equivalent to the full replay validator', () => {
    const valid = [
      { op: 'append', chunk: { type: 'start' } },
      { op: 'append', chunk: { type: 'start-step' } },
      { op: 'append', chunk: { type: 'text-start', id: 'text-1' } },
      { op: 'append', chunk: { type: 'text-delta', id: 'text-1', delta: 'Done' } },
      { op: 'append', chunk: { type: 'text-end', id: 'text-1' } },
      {
        op: 'append',
        chunk: { type: 'tool-input-available', toolCallId: 'tool-1', toolName: 'write', input: {} },
      },
      {
        op: 'append',
        chunk: { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'tool-1' },
      },
      { op: 'status', status: 'waiting_for_approval' },
      {
        op: 'append',
        chunk: { type: 'tool-approval-response', approvalId: 'approval-1', approved: true },
      },
      { op: 'append', chunk: { type: 'tool-output-available', toolCallId: 'tool-1', output: {} } },
      { op: 'append', chunk: { type: 'finish-step' } },
      { op: 'append', chunk: { type: 'finish', finishReason: 'stop' } },
      { op: 'terminal', status: 'completed' },
    ] as const;
    const invalidCases = [
      [{ op: 'append', chunk: { type: 'start-step' } }],
      [
        valid[0],
        valid[1],
        { op: 'append', chunk: { type: 'text-delta', id: 'missing', delta: 'x' } },
      ],
      [
        valid[0],
        valid[1],
        valid[5],
        valid[6],
        {
          op: 'append',
          chunk: { type: 'tool-output-available', toolCallId: 'tool-1', output: {} },
        },
      ],
      [valid[0], valid[1], valid[2], { op: 'append', chunk: { type: 'finish-step' } }],
      [valid[0], { op: 'terminal', status: 'completed' }],
    ];
    const assertEquivalent = (unsequenced: readonly Record<string, unknown>[]) => {
      const full = createRunStreamEnvelopeLifecycleValidator();
      let compact = initialCompactRunStreamState();
      for (const [sequence, fields] of unsequenced.entries()) {
        const envelope = runStreamEnvelopeSchema.parse({
          runId: 'run-equivalence',
          sequence,
          generation: 0,
          ...fields,
        });
        const fullResult = full.accept(envelope);
        const compactResult = transitionCompactRunStreamState(compact, envelope);
        expect(compactResult.success).toBe(fullResult.success);
        if (!compactResult.success) return false;
        compact = compactResult.state;
      }
      return true;
    };

    expect(assertEquivalent(valid)).toBe(true);
    for (const invalid of invalidCases) expect(assertEquivalent(invalid)).toBe(false);
  });

  it('applies a large append stream with one incremental lifecycle transition per chunk', () => {
    let lifecycleTransitions = 0;
    let checkpointMaterializations = 0;
    const validator = new RunStreamEnvelopeLifecycleValidator(undefined, {
      onUIMessageLifecycleTransition: () => {
        lifecycleTransitions += 1;
      },
      onCheckpointMaterialized: () => {
        checkpointMaterializations += 1;
      },
    });
    const chunks = [
      { type: 'start' as const },
      { type: 'start-step' as const },
      { type: 'text-start' as const, id: 'text-1' },
      ...Array.from({ length: 4_093 }, () => ({
        type: 'text-delta' as const,
        id: 'text-1',
        delta: 'x',
      })),
    ];

    for (const [sequence, chunk] of chunks.entries()) {
      expect(
        validator.acceptIncremental({
          runId: 'run-linear',
          sequence,
          generation: 0,
          op: 'append',
          chunk,
        })
      ).toMatchObject({ success: true, disposition: 'applied' });
    }

    expect(lifecycleTransitions).toBe(chunks.length);
    expect(checkpointMaterializations).toBe(0);
    expect(
      validator.acceptIncremental({
        runId: 'run-linear',
        sequence: chunks.length - 1,
        generation: 0,
        op: 'append',
        chunk: chunks.at(-1),
      })
    ).toMatchObject({ success: true, disposition: 'ignored_duplicate' });
    expect(lifecycleTransitions).toBe(chunks.length);
    expect(checkpointMaterializations).toBe(0);

    // 4,096 chunks used to be the retention ceiling, so this used to be the
    // first append over the line. It is now well inside the budget (the ceiling
    // is RUN_STREAM_UI_CHUNK_LIMIT, with RUNTIME_LIMITS.unacknowledgedBytes as
    // the real bound), and the point of THIS test is the transition accounting
    // above — one lifecycle transition per chunk, no checkpoint materialized.
    // The retention boundary itself is owned by test/run-stream-retention.ts,
    // which pins both the count headroom and the byte cap.
    expect(
      validator.acceptIncremental({
        runId: 'run-linear',
        sequence: chunks.length,
        generation: 0,
        op: 'append',
        chunk: { type: 'text-delta', id: 'text-1', delta: 'still-within-budget' },
      })
    ).toMatchObject({ success: true, disposition: 'applied' });
    expect(lifecycleTransitions).toBe(chunks.length + 1);
    expect(checkpointMaterializations).toBe(0);

    const checkpoint = validator.snapshot();
    expect(checkpoint.uiChunks).toHaveLength(chunks.length + 1);
    expect(checkpointMaterializations).toBe(1);
  });

  it('statefully applies reset while preserving global sequence and replacing generation', () => {
    const validator = createRunStreamEnvelopeLifecycleValidator();
    expect(
      validator.acceptBatch([
        {
          runId: 'run-1',
          sequence: 0,
          generation: 0,
          op: 'append',
          chunk: { type: 'start' },
        },
        {
          runId: 'run-1',
          sequence: 1,
          generation: 0,
          op: 'append',
          chunk: { type: 'start-step' },
        },
        {
          runId: 'run-1',
          sequence: 2,
          generation: 0,
          op: 'append',
          chunk: { type: 'text-start', id: 'partial' },
        },
        {
          runId: 'run-1',
          sequence: 3,
          generation: 1,
          op: 'reset',
          reason: 'lease_expired',
        },
        {
          runId: 'run-1',
          sequence: 4,
          generation: 1,
          op: 'append',
          chunk: { type: 'start', messageId: 'retry-message' },
        },
      ]).success
    ).toBe(true);
    expect(validator.snapshot()).toMatchObject({
      lastSequence: 4,
      generation: 1,
      runTerminal: false,
    });
    expect(validator.snapshot().uiChunks).toEqual([{ type: 'start', messageId: 'retry-message' }]);
  });

  it('ignores duplicate envelopes idempotently and rejects only forward sequence gaps', () => {
    const validator = createRunStreamEnvelopeLifecycleValidator();
    const first = {
      runId: 'run-1',
      sequence: 0,
      generation: 0,
      op: 'append',
      chunk: { type: 'start' },
    } as const;
    expect(validator.accept(first)).toMatchObject({ success: true, disposition: 'applied' });
    const beforeDuplicate = validator.snapshot();
    expect(validator.accept(first)).toMatchObject({
      success: true,
      disposition: 'ignored_duplicate',
    });
    expect(validator.snapshot()).toEqual(beforeDuplicate);
    expect(
      validator.accept({
        ...first,
        sequence: 2,
        chunk: { type: 'start-step' },
      }).success
    ).toBe(false);
    expect(validator.snapshot()).toEqual(beforeDuplicate);
  });

  it('keeps uncertainty/reconciliation resumable and terminal status independent of finish reason', () => {
    const uncertainty = createRunStreamEnvelopeLifecycleValidator();
    expect(
      uncertainty.acceptBatch([
        {
          runId: 'run-1',
          sequence: 0,
          generation: 0,
          op: 'append',
          chunk: { type: 'start' },
        },
        {
          runId: 'run-1',
          sequence: 1,
          generation: 0,
          op: 'append',
          chunk: createSafeModelErrorChunk(new Error('provider secret')),
        },
        {
          runId: 'run-1',
          sequence: 2,
          generation: 0,
          op: 'status',
          status: 'outcome_unknown',
          error: createPublicError('outcome_unknown'),
        },
        {
          runId: 'run-1',
          sequence: 3,
          generation: 1,
          op: 'reset',
          reason: 'reconciliation',
        },
        {
          runId: 'run-1',
          sequence: 4,
          generation: 1,
          op: 'status',
          status: 'reconciling',
        },
        {
          runId: 'run-1',
          sequence: 5,
          generation: 2,
          op: 'reset',
          reason: 'reconciliation',
        },
      ]).success
    ).toBe(true);
    expect(uncertainty.snapshot()).toMatchObject({
      lastSequence: 5,
      generation: 2,
      status: 'running',
      runTerminal: false,
    });
    expect(
      runStreamEnvelopeSchema.safeParse({
        runId: 'run-1',
        sequence: 6,
        generation: 2,
        op: 'terminal',
        status: 'outcome_unknown',
        error: createPublicError('outcome_unknown'),
      }).success
    ).toBe(false);

    for (const terminal of [
      { status: 'completed' as const },
      { status: 'failed' as const, error: createPublicError('internal_boundary_error') },
      { status: 'cancelled' as const },
    ]) {
      const validator = createRunStreamEnvelopeLifecycleValidator();
      expect(
        validator.acceptBatch([
          {
            runId: 'run-terminal',
            sequence: 0,
            generation: 0,
            op: 'append',
            chunk: { type: 'start' },
          },
          {
            runId: 'run-terminal',
            sequence: 1,
            generation: 0,
            op: 'append',
            chunk: { type: 'start-step' },
          },
          {
            runId: 'run-terminal',
            sequence: 2,
            generation: 0,
            op: 'append',
            chunk: { type: 'finish-step' },
          },
          {
            runId: 'run-terminal',
            sequence: 3,
            generation: 0,
            op: 'append',
            chunk: { type: 'finish', finishReason: 'stop' },
          },
          {
            runId: 'run-terminal',
            sequence: 4,
            generation: 0,
            op: 'terminal',
            ...terminal,
          },
        ]).success
      ).toBe(true);
    }
  });
});

describe('W1 response parsing', () => {
  it.each([
    [startRunResponseSchema, { ok: true, value: { run } }],
    [getRunResponseSchema, { ok: true, value: { run } }],
    [
      stopRunResponseSchema,
      { ok: true, value: { runId: 'run-1', status: 'running', cancelRequested: true } },
    ],
    [
      subscribeRunResponseSchema,
      {
        ok: true,
        value: {
          subscriptionId: 'subscription-1',
          runId: 'run-1',
          afterSequence: null,
          replayFromSequence: 0,
          latestSequence: 10,
          status: 'running',
          transport: 'message-port',
          protocolVersion: 1,
        },
      },
    ],
    [
      ackRunResponseSchema,
      {
        ok: true,
        value: {
          runId: 'run-1',
          subscriptionId: 'subscription-1',
          acknowledgedThroughSequence: 10,
        },
      },
    ],
  ])('parses a valid successful response', (schema, response) => {
    expect(schema.safeParse(response).success).toBe(true);
    expect(schema.safeParse({ ...response, extra: true }).success).toBe(false);
  });

  it('carries the product settlement marker beside the run, never inside it (S-4)', () => {
    const read = (value: unknown) => getRunResponseSchema.safeParse({ ok: true, value });
    expect(read({ run, productSettledAt: timestamp }).success).toBe(true);
    expect(read({ run, productSettledAt: null }).success).toBe(true);
    expect(read({ run }).success).toBe(true);
    expect(read({ run, productSettledAt: 'after the finaliser' }).success).toBe(false);
    expect(read({ run: { ...run, productSettledAt: timestamp } }).success).toBe(false);
  });

  it('parses only redacted typed public errors', () => {
    expect(startRunResponseSchema.safeParse({ ok: false, error }).success).toBe(true);
    for (const unsafeError of [
      { ...error, stack: '/Users/person/secret.ts:1' },
      { ...error, cause: { apiKey: 'secret' } },
      { ...error, details: { input: 'raw boundary payload' } },
      { ...error, code: 'SQLITE_BUSY' },
      { ...error, message: '' },
    ]) {
      expect(startRunResponseSchema.safeParse({ ok: false, error: unsafeError }).success).toBe(
        false
      );
    }
  });

  it('constructs public errors from trusted definitions without reflecting internal causes', () => {
    const sentinel = new Error('sk-secret at /Users/private/source.ts\nstack');
    const mapped = mapToPublicError('internal_boundary_error', sentinel);
    expect(mapped).toEqual(createPublicError('internal_boundary_error'));
    expect(JSON.stringify(mapped)).not.toContain('secret');
    expect(JSON.stringify(mapped)).not.toContain('/Users');
    expect(JSON.stringify(mapped)).not.toContain('stack');
    expect(
      startRunResponseSchema.safeParse({
        ok: false,
        error: { ...mapped, message: sentinel.message },
      }).success
    ).toBe(false);
  });

  it('uses only the fixed, nonretryable installed-skill capacity message', () => {
    const error = createPublicError('skill_capacity_reached');
    expect(error).toEqual({
      code: 'skill_capacity_reached',
      message: "There's no room for another skill. Remove one first.",
      retryable: false,
    });
    expect(publicErrorSchema.safeParse(error).success).toBe(true);
    expect(
      publicErrorSchema.safeParse({ ...error, message: 'private install detail' }).success
    ).toBe(false);
  });

  it('uses only the fixed, nonretryable add-skill refusal messages', () => {
    for (const [code, message] of [
      [
        'skill_folder_invalid',
        "This folder isn't a skill Worksmith can add. A skill folder has a SKILL.md file with a name and a description.",
      ],
      ['skill_name_taken', 'A skill with this name already exists.'],
    ] as const) {
      const error = createPublicError(code);
      expect(error).toEqual({ code, message, retryable: false });
      expect(publicErrorSchema.safeParse(error).success).toBe(true);
      expect(publicErrorSchema.safeParse({ ...error, message: 'invalid-name' }).success).toBe(
        false
      );
    }
  });

  it('rejects contradictory and unsafe subscription setup responses', () => {
    const value = {
      subscriptionId: 'subscription-1',
      runId: 'run-1',
      afterSequence: 10,
      replayFromSequence: 11,
      latestSequence: 20,
      status: 'running',
      transport: 'message-port',
      protocolVersion: 1,
    } as const;
    expect(subscribeRunResponseSchema.safeParse({ ok: true, value }).success).toBe(true);
    expect(
      subscribeRunResponseSchema.safeParse({
        ok: true,
        value: { ...value, replayFromSequence: 12 },
      }).success
    ).toBe(false);
    expect(
      subscribeRunResponseSchema.safeParse({
        ok: true,
        value: { ...value, afterSequence: 21 },
      }).success
    ).toBe(false);
    expect(
      subscribeRunResponseSchema.safeParse({
        ok: true,
        value: {
          ...value,
          afterSequence: 10,
          latestSequence: null,
          replayFromSequence: null,
        },
      }).success
    ).toBe(false);
    expect(
      subscribeRunExchangeSchema.safeParse({
        request: { runId: 'run-1', afterSequence: 10 },
        response: { ok: true, value },
      }).success
    ).toBe(true);
    expect(
      subscribeRunExchangeSchema.safeParse({
        request: { runId: 'other-run', afterSequence: 10 },
        response: { ok: true, value },
      }).success
    ).toBe(false);
    expect(
      subscribeRunExchangeSchema.safeParse({
        request: { runId: 'run-1', afterSequence: 9 },
        response: { ok: true, value },
      }).success
    ).toBe(false);
  });
});

describe('W1 MessagePort and legacy channel declarations', () => {
  it('declares subscribe as a one-port lifecycle-validated stream channel', () => {
    expect(channelMap.agent.subscribeRun).toMatchObject({
      kind: 'message-port',
      transferredPorts: 1,
      lifecycle: 'run-envelope-v1',
    });
    expect(channelMap.agent.startRun.kind).toBe('invoke');
    expect(channelMap.agent.subscribeRun.exchange).toBe(subscribeRunExchangeSchema);
    expect(channelMap.agent.subscribeRun.checkpoint).toBe(runStreamLifecycleCheckpointSchema);
  });

  it('statefully correlates setup, offered bounds, acknowledgements, backpressure, and close', () => {
    const exchange = {
      request: { runId: 'run-1', afterSequence: null },
      response: {
        ok: true,
        value: {
          subscriptionId: 'subscription-1',
          runId: 'run-1',
          afterSequence: null,
          replayFromSequence: uiSequence(0),
          latestSequence: uiSequence(10),
          status: 'running',
          transport: 'message-port',
          protocolVersion: 1,
        },
      },
    } as const;
    const validator = createRunStreamSubscriptionValidator(exchange);
    const delivery = {
      type: 'batch',
      subscriptionId: 'subscription-1',
      envelopes: [
        {
          runId: 'run-1',
          sequence: 0,
          generation: 0,
          op: 'append',
          chunk: { type: 'start' },
        },
      ],
    } as const;
    expect(validator.acceptDelivery(delivery)).toMatchObject({
      success: true,
      disposition: 'applied',
    });
    expect(validator.acceptDelivery(delivery)).toMatchObject({
      success: true,
      disposition: 'ignored_duplicate',
    });
    expect(validator.snapshot()).toMatchObject({
      highestOfferedSequence: 0,
      acknowledgedThroughSequence: null,
      unacknowledgedEnvelopes: 1,
      closed: false,
    });
    expect(
      validator.acceptControl({
        type: 'ack',
        subscriptionId: 'subscription-1',
        runId: 'run-1',
        throughSequence: 1,
      }).success
    ).toBe(false);
    expect(
      validator.acceptControl({
        type: 'ack',
        subscriptionId: 'subscription-1',
        runId: 'run-1',
        throughSequence: 0,
      }).success
    ).toBe(true);
    expect(
      validator.acceptDelivery({
        type: 'backpressure',
        subscriptionId: 'subscription-1',
        queuedEnvelopes: 1,
        queuedBytes: 100,
        acknowledgedThroughSequence: 0,
        retryAfterMs: 100,
      }).success
    ).toBe(true);
    expect(
      validator.acceptDelivery({
        type: 'closed',
        subscriptionId: 'subscription-1',
        reason: 'backpressure',
        error: createPublicError('stream_gap'),
      }).success
    ).toBe(true);
    expect(validator.acceptDelivery(delivery).success).toBe(false);
    expect(
      validator.acceptControl({
        type: 'detach',
        subscriptionId: 'subscription-1',
        runId: 'run-1',
        reason: 'navigation',
      }).success
    ).toBe(false);

    expect(() =>
      channelMap.agent.subscribeRun.createStateValidator({
        ...exchange,
        response: {
          ...exchange.response,
          value: { ...exchange.response.value, runId: 'other-run' },
        },
      })
    ).toThrow();

    const retained = runStreamLifecycleCheckpointSchema.parse({
      runId: 'run-1',
      lastSequence: 0,
      generation: 0,
      uiChunks: [{ type: 'start' }],
      status: 'running',
      runTerminal: false,
    });
    expect(() =>
      channelMap.agent.subscribeRun.createStateValidator(
        {
          request: { runId: 'run-1', afterSequence: uiSequence(0) },
          response: {
            ok: true,
            value: {
              subscriptionId: 'subscription-terminal',
              runId: 'run-1',
              afterSequence: uiSequence(0),
              replayFromSequence: null,
              latestSequence: uiSequence(0),
              status: 'completed',
              transport: 'message-port',
              protocolVersion: 1,
            },
          },
        },
        retained
      )
    ).toThrow();

    const terminalRetained = runStreamLifecycleCheckpointSchema.parse({
      runId: 'run-1',
      lastSequence: 4,
      generation: 0,
      uiChunks: [
        { type: 'start' },
        { type: 'start-step' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ],
      status: 'completed',
      runTerminal: true,
    });
    expect(() =>
      channelMap.agent.subscribeRun.createStateValidator(
        subscribeRunExchangeSchema.parse({
          request: { runId: 'run-1', afterSequence: 4 },
          response: {
            ok: true,
            value: {
              subscriptionId: 'subscription-impossible-replay',
              runId: 'run-1',
              afterSequence: 4,
              replayFromSequence: 5,
              latestSequence: 5,
              status: 'completed',
              transport: 'message-port',
              protocolVersion: 1,
            },
          },
        }),
        terminalRetained
      )
    ).toThrow();
  });

  it('strictly validates delivery batches, backpressure, close, ack, and detach controls', () => {
    const delivery = {
      type: 'batch',
      subscriptionId: 'subscription-1',
      envelopes: [
        {
          runId: 'run-1',
          sequence: 0,
          generation: 0,
          op: 'append',
          chunk: { type: 'start', messageId: 'message-1' },
        },
      ],
    } as const;
    expect(runStreamDeliverySchema.safeParse(delivery).success).toBe(true);
    expect(runStreamDeliverySchema.safeParse({ ...delivery, port: 'forged' }).success).toBe(false);
    expect(
      runStreamDeliverySchema.safeParse({
        type: 'backpressure',
        subscriptionId: 'subscription-1',
        queuedEnvelopes: 10,
        queuedBytes: 1_024,
        acknowledgedThroughSequence: 4,
        retryAfterMs: 250,
      }).success
    ).toBe(true);

    const lifecycle = createRunStreamEnvelopeLifecycleValidator();
    expect(validateRunStreamDelivery(lifecycle, delivery).success).toBe(true);
    expect(lifecycle.snapshot().lastSequence).toBe(0);
    expect(
      validateRunStreamDelivery(lifecycle, {
        ...delivery,
        envelopes: [
          {
            runId: 'run-1',
            sequence: 1,
            generation: 0,
            op: 'terminal',
            status: 'completed',
          },
        ],
      }).success
    ).toBe(false);
    expect(lifecycle.snapshot().lastSequence).toBe(0);
    expect(
      runStreamDeliverySchema.safeParse({
        type: 'backpressure',
        subscriptionId: 'subscription-1',
        queuedEnvelopes: RUNTIME_LIMITS.unacknowledgedEnvelopes + 1,
        queuedBytes: 1_024,
        acknowledgedThroughSequence: 4,
        retryAfterMs: 250,
      }).success
    ).toBe(false);
    expect(
      runStreamDeliverySchema.safeParse({
        type: 'closed',
        subscriptionId: 'subscription-1',
        reason: 'runtime_unavailable',
        error,
      }).success
    ).toBe(true);

    for (const control of [
      {
        type: 'ack',
        subscriptionId: 'subscription-1',
        runId: 'run-1',
        throughSequence: 4,
      },
      {
        type: 'detach',
        subscriptionId: 'subscription-1',
        runId: 'run-1',
        reason: 'navigation',
      },
    ]) {
      expect(runStreamControlSchema.safeParse(control).success).toBe(true);
      expect(runStreamControlSchema.safeParse({ ...control, cancel: true }).success).toBe(false);
    }
  });

  it('makes every pre-W1 channel request and response strict and bounded', () => {
    expect(channelMap.shell.getAppVersion.request.safeParse(undefined).success).toBe(true);
    expect(channelMap.shell.getAppVersion.request.safeParse({}).success).toBe(false);
    expect(
      channelMap.shell.getAppVersion.response.safeParse({ version: '1.0.0', extra: true }).success
    ).toBe(false);
    const approvalTokenRequest = {
      clientRequestId: 'approval-decision-1',
      runId: 'run-1',
      approvalId: 'approval-1',
      approved: true,
    } as const;
    expect(channelMap.shell.mintApprovalToken.request.safeParse(approvalTokenRequest).success).toBe(
      true
    );
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        ...approvalTokenRequest,
        approved: false,
      }).success
    ).toBe(true);
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        ...approvalTokenRequest,
        approved: 'approve',
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        ...approvalTokenRequest,
        toolName: 'renderer_must_not_select_authority',
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        ...approvalTokenRequest,
        rawKey: 'secret',
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        clientRequestId: approvalTokenRequest.clientRequestId,
        runId: approvalTokenRequest.runId,
        approvalId: approvalTokenRequest.approvalId,
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.request.safeParse({
        ...approvalTokenRequest,
        clientRequestId: 'x'.repeat(RUNTIME_LIMITS.idCharacters + 1),
      }).success
    ).toBe(false);

    const approvalTokenResponse = {
      ok: true,
      value: { token: 'a'.repeat(32), expiresAt: timestamp },
    } as const;
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse(approvalTokenResponse).success
    ).toBe(true);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({
        ...approvalTokenResponse,
        stack: 'secret',
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({
        ...approvalTokenResponse,
        value: { ...approvalTokenResponse.value, stack: 'secret' },
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({
        ...approvalTokenResponse,
        value: { token: approvalTokenResponse.value.token },
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({
        ...approvalTokenResponse,
        value: { ...approvalTokenResponse.value, expiresAt: 'not-a-timestamp' },
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({
        ...approvalTokenResponse,
        value: { ...approvalTokenResponse.value, token: 'a'.repeat(4_097) },
      }).success
    ).toBe(false);
    expect(
      channelMap.shell.mintApprovalToken.response.safeParse({ ok: false, error }).success
    ).toBe(true);

    const approval = {
      id: 'approval-1',
      runId: 'run-1',
      toolName: 'write_file',
      riskProfile: 'high',
      summary: 'Write report',
      redactedArgs: {},
      requestedAt: timestamp,
    } as const;
    expect(channelMap.agent.listApprovals.request.safeParse({ runId: 'run-1' }).success).toBe(true);
    expect(
      channelMap.agent.listApprovals.request.safeParse({ runId: 'run-1', extra: true }).success
    ).toBe(false);
    expect(
      channelMap.agent.listApprovals.response.safeParse({
        ok: true,
        value: { approval },
      }).success
    ).toBe(true);
    expect(
      channelMap.agent.listApprovals.response.safeParse({
        ok: true,
        value: { approval: null },
      }).success
    ).toBe(true);
    expect(channelMap.agent.listApprovals.response.safeParse({ ok: false, error }).success).toBe(
      true
    );
    expect(channelMap.agent.listApprovals.response.safeParse([approval]).success).toBe(false);
    expect(
      channelMap.agent.listApprovals.response.safeParse({
        ok: true,
        value: { approval: { ...approval, expiresAt: timestamp } },
      }).success
    ).toBe(false);

    const approvalResolutionRequest = {
      clientRequestId: approvalTokenRequest.clientRequestId,
      runId: approvalTokenRequest.runId,
      approvalId: approvalTokenRequest.approvalId,
      approved: approvalTokenRequest.approved,
      token: approvalTokenResponse.value.token,
    } as const;
    expect(
      channelMap.agent.resolveApproval.request.safeParse(approvalResolutionRequest).success
    ).toBe(true);
    expect(
      channelMap.agent.resolveApproval.request.safeParse({
        ...approvalResolutionRequest,
        approved: false,
      }).success
    ).toBe(true);
    expect(
      channelMap.agent.resolveApproval.request.safeParse({
        ...approvalResolutionRequest,
        approved: 'approve',
      }).success
    ).toBe(false);
    expect(
      channelMap.agent.resolveApproval.request.safeParse({
        ...approvalResolutionRequest,
        extra: true,
      }).success
    ).toBe(false);
    expect(
      channelMap.agent.resolveApproval.request.safeParse({
        ...approvalResolutionRequest,
        token: 'a'.repeat(4_097),
      }).success
    ).toBe(false);
    expect(
      channelMap.agent.resolveApproval.request.safeParse({
        clientRequestId: approvalResolutionRequest.clientRequestId,
        runId: approvalResolutionRequest.runId,
        approvalId: approvalResolutionRequest.approvalId,
        token: approvalResolutionRequest.token,
      }).success
    ).toBe(false);
    expect(
      channelMap.agent.resolveApproval.response.safeParse({ ok: true, value: { run } }).success
    ).toBe(true);
    expect(channelMap.agent.resolveApproval.response.safeParse({ ok: false, error }).success).toBe(
      true
    );
    expect(
      channelMap.agent.resolveApproval.response.safeParse({
        ok: true,
        value: { run },
        extra: true,
      }).success
    ).toBe(false);
    expect(channelMap.agent.resolveApproval.response.safeParse({ ok: true }).success).toBe(false);

    const project = {
      id: 'project-1',
      name: 'Project',
      root: '/workspace',
      remote: false,
      overflow: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    } as const;
    expect(
      channelMap.store.listProjects.response.safeParse({
        ok: true,
        value: { projects: [project] },
      }).success
    ).toBe(true);
    expect(
      channelMap.store.listProjects.response.safeParse({
        ok: true,
        value: { projects: [{ ...project, extra: true }] },
      }).success
    ).toBe(false);

    const task = {
      id: 'task-1',
      projectId: null,
      agentId: 'assistant',
      title: 'Task',
      outcome: null,
      lifecycle: 'open',
      howStarted: 'user',
      triggerProvenance: null,
      status: 'running',
      worldRunRef: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: timestamp,
      completedAt: null,
    } as const;
    expect(channelMap.store.listTasks.response.safeParse([task]).success).toBe(true);
    expect(channelMap.store.listTasks.response.safeParse([{ ...task, extra: true }]).success).toBe(
      false
    );

    const schedule = {
      id: 'schedule-1',
      projectId: null,
      title: 'Daily report',
      cron: '0 9 * * 1',
      prompt: 'Write report',
      enabled: true,
      createdAt: timestamp,
      nextRunAt: null,
      lastRunAt: null,
      agentId: 'assistant',
      executionMode: 'standalone',
      batchEvents: true,
      rateCap: null,
      triggerProvenance: 'Started by: Daily report',
    } as const;
    expect(channelMap.store.listSchedules.response.safeParse([schedule]).success).toBe(true);
    expect(
      channelMap.store.listSchedules.response.safeParse([{ ...schedule, extra: true }]).success
    ).toBe(false);
  });
});
