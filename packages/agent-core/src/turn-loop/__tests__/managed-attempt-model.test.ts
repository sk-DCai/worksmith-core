import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { describe, expect, it, vi } from 'vitest';
import {
  createManagedAttemptModel,
  ManagedAttemptError,
  type ManagedAttemptModelOptions,
} from '../managed-attempt-model.js';

const call: LanguageModelV4CallOptions = {
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  maxOutputTokens: 64,
};
const finish = {
  type: 'part',
  part: {
    type: 'finish',
    finishReason: { unified: 'stop' },
    usage: { inputTokens: {}, outputTokens: {} },
  },
};
const diagnostic = {
  type: 'diagnostic',
  diagnostic: {
    attemptId: 'attempt_one',
    state: 'completed',
    usage: null,
    route: {
      requestedProvider: 'bedrock',
      actualProvider: null,
      actualModel: null,
      credentialType: null,
    },
    gatewayGenerationId: null,
    gatewayCost: null,
  },
};
const response = (...rows: unknown[]) =>
  new Response(rows.map((r) => `${JSON.stringify(r)}\n`).join(''), {
    headers: { 'content-type': 'application/x-ndjson' },
  });
function model(
  sendAttempt: ManagedAttemptModelOptions['sendAttempt'] = async () => response(finish, diagnostic),
  onDiagnostic?: () => void
) {
  const send = vi.fn(sendAttempt);
  return {
    sendAttempt: send,
    value: createManagedAttemptModel({
      modelId: 'anthropic/claude-sonnet-4.6',
      runId: 'run_one',
      attemptId: 'attempt_one',
      stepIndex: 0,
      sendAttempt: send,
      onDiagnostic,
    }),
  };
}
async function drain(stream: ReadableStream<unknown>) {
  const reader = stream.getReader();
  const parts: unknown[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return parts;
    parts.push(next.value);
  }
}

describe('managed model adapter certainty and stream validation', () => {
  it('retains signed Bedrock reasoning continuity but strips routing/credential metadata from history', async () => {
    const { value, sendAttempt } = model();
    await drain(
      (
        await value.doStream({
          ...call,
          prompt: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'reasoning',
                  text: 'Consider it.',
                  providerOptions: {
                    bedrock: { signature: 'signed-history' },
                    amazonBedrock: { signature: 'signed-history' },
                    gateway: { byok: { bedrock: [{ apiKey: 'cannot-cross' }] }, only: ['other'] },
                  },
                },
              ],
            },
          ],
        })
      ).stream
    );
    expect(sendAttempt.mock.calls[0]?.[0]).toMatchObject({
      prompt: [
        {
          content: [
            {
              providerOptions: {
                bedrock: { signature: 'signed-history' },
                amazonBedrock: { signature: 'signed-history' },
              },
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(sendAttempt.mock.calls)).not.toContain('cannot-cross');
  });
  it('publishes completion only with a complete matching receipt and isolates diagnostics callback failures', async () => {
    const { value } = model(undefined, () => {
      throw new Error('subscriber failed');
    });
    const parts = await drain((await value.doStream(call)).stream);
    expect(parts).toEqual([finish.part]);
    for (const rows of [
      [finish],
      [diagnostic],
      [
        finish,
        {
          ...diagnostic,
          diagnostic: {
            ...diagnostic.diagnostic,
            attemptId: 'other',
          },
        },
      ],
      [finish, diagnostic, finish],
    ]) {
      const invalid = model(vi.fn(async () => response(...rows)));
      await expect(drain((await invalid.value.doStream(call)).stream)).rejects.toMatchObject({
        certainty: 'unknown',
        billing: { status: 'unknown_after_interrupt' },
      });
    }
  });
  it('does not repeat a refused or uncertain transport request or reflect service/proxy error text', async () => {
    for (const [status, body, certainty] of [
      [
        429,
        JSON.stringify({ error: 'test_limit_exceeded', dispatch: 'not_dispatched' }),
        'pre_acceptance',
      ],
      [409, JSON.stringify({ error: 'attempt_outcome_unknown', dispatch: 'unknown' }), 'unknown'],
      [500, 'TOKEN_DO_NOT_REFLECT', 'unknown'],
    ] as const) {
      const send = vi.fn(async () => new Response(body, { status }));
      const { value } = model(send);
      await expect(value.doStream(call)).rejects.toMatchObject({ certainty });
      try {
        await value.doStream(call);
      } catch (error) {
        expect(String(error)).not.toContain('TOKEN_DO_NOT_REFLECT');
      }
      expect(send).toHaveBeenCalledTimes(2); // two explicit caller attempts, zero internal retries
    }
  });
  it('reports a pre-token refusal as pre-acceptance and a mid-stream one as unknown', async () => {
    const refusal = {
      type: 'diagnostic',
      diagnostic: { ...diagnostic.diagnostic, state: 'refused', failure: 'provider_refused' },
    };
    // Nothing was generated, so the turn loop may try again under a new attempt.
    const refused = model(async () =>
      response({ type: 'part', part: { type: 'stream-start', warnings: [] } }, refusal, {
        type: 'error',
        code: 'attempt_refused',
      })
    );
    await expect(drain((await refused.value.doStream(call)).stream)).rejects.toMatchObject({
      code: 'attempt_refused',
      certainty: 'pre_acceptance',
      billing: { status: 'none' },
    });
    // The same code after real content cannot claim nothing was spent.
    const streamed = model(async () =>
      response(
        { type: 'part', part: { type: 'text-start', id: 'txt' } },
        { type: 'error', code: 'attempt_refused' }
      )
    );
    await expect(drain((await streamed.value.doStream(call)).stream)).rejects.toMatchObject({
      certainty: 'unknown',
      billing: { status: 'unknown_after_interrupt' },
    });
  });
  it('does not call transport on a pre-aborted signal or unsupported media', async () => {
    const { value, sendAttempt } = model();
    const abort = new AbortController();
    abort.abort();
    await expect(value.doStream({ ...call, abortSignal: abort.signal })).rejects.toThrow();
    await expect(
      value.doStream({
        ...call,
        prompt: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                mediaType: 'image/png',
                data: { type: 'url', url: new URL('https://internal.invalid') },
              },
            ],
          },
        ],
      })
    ).rejects.toBeInstanceOf(ManagedAttemptError);
    expect(sendAttempt).not.toHaveBeenCalled();
  });
  it('settles abort when the transport ignores its signal', async () => {
    const send = vi.fn(() => new Promise<Response>(() => {}));
    const { value } = model(send);
    const abort = new AbortController();
    const result = value.doStream({ ...call, abortSignal: abort.signal });
    abort.abort();
    await expect(result).rejects.toMatchObject({ certainty: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('settles an aborted stalled body without publishing a fake finish', async () => {
    const send = vi.fn(
      async () =>
        new Response(new ReadableStream(), {
          headers: { 'content-type': 'application/x-ndjson' },
        })
    );
    const { value } = model(send);
    const abort = new AbortController();
    const stream = (await value.doStream({ ...call, abortSignal: abort.signal })).stream;
    const pending = drain(stream);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ certainty: 'unknown' });
  });
});
