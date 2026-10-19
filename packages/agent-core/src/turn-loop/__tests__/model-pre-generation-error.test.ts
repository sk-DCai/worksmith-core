import { describe, expect, it } from 'vitest';
import { classifyFailedDispatch } from '../failed-dispatch.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import {
  ModelPreGenerationError,
  preGenerationTurnErrorKind,
} from '../model-pre-generation-error.js';
import { classifyRecovery } from '../recovery-policy.js';

const refused = (statusCode: number) =>
  Object.assign(new Error('private backend detail'), {
    name: 'AI_APICallError',
    url: 'https://chatgpt.com/backend-api/codex/responses',
    statusCode,
  });

function failure(cause: unknown, modelContentStreamed = false) {
  return classifyFailedDispatch({
    cause,
    modelContentStreamed,
    delivered: false,
    dispatchRecorded: true,
    streamStalled: false,
    cancelled: false,
  }).modelFailure;
}

describe('pre-generation reporting and retry safety', () => {
  it('keeps a local refusal identifiable after the loop wraps away subclass fields', () => {
    const cause = new ModelPreGenerationError('model_source_refused');
    const classified = failure(cause);
    expect(classified).not.toBeInstanceOf(ModelPreGenerationError);
    expect(classified.billing).toEqual({ status: 'none' });
    expect(preGenerationTurnErrorKind('openai-chatgpt', classified, false, cause)).toBe(
      'model_source_refused'
    );
    expect(classifyRecovery({ cause, attemptNumber: 1, maxAttempts: 2 }).action).toBe(
      'abort-visible'
    );
  });

  it('only retries a local renewal failure explicitly marked transient', () => {
    const cause = new ModelPreGenerationError('model_dispatch_failed', true);
    const decision = classifyRecovery({ cause, attemptNumber: 1, maxAttempts: 2 });
    expect(decision).toMatchObject({
      action: 'backoff-with-jitter',
      certainty: 'pre_acceptance',
      billingStatus: 'none',
    });
  });

  it('keeps a 4xx after model content and a 5xx before content uncertain', () => {
    for (const [status, streamed] of [
      [400, true],
      [503, false],
    ] as const) {
      const cause = new ModelDispatchError('unknown', 'failed', refused(status));
      const classified = failure(cause, streamed);
      expect(classified.certainty).toBe('unknown');
      expect(classified.billing).toEqual({ status: 'unknown_after_interrupt' });
      expect(preGenerationTurnErrorKind('openai-chatgpt', classified, streamed, cause)).toBe(
        'model_stream_failed'
      );
    }
  });

  it('keeps other routes on their existing terminal error policy', () => {
    const cause = new ModelDispatchError('unknown', 'failed', refused(400));
    expect(preGenerationTurnErrorKind('worksmith-managed', failure(cause), false, cause)).toBe(
      'model_stream_failed'
    );
  });
});
