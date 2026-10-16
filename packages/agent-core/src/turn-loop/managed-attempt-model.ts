import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import {
  MANAGED_ATTEMPT_MAX_BYTES,
  MANAGED_STREAM_MAX_BYTES,
  type ManagedAttemptDiagnostic,
  type ManagedAttemptRequest,
  type ManagedSetupAttemptRequest,
  managedAttemptErrorSchema,
  managedAttemptEventSchema,
  managedAttemptRequestSchema,
  managedSetupAttemptRequestSchema,
  managedThinkingMetadataSchema,
} from '@worksmith/protocol';
import { ModelDispatchError } from './model-dispatch-error.js';

export class ManagedAttemptError extends ModelDispatchError {
  readonly retryable = false;
  constructor(
    readonly code: string,
    readonly dispatch: 'not_dispatched' | 'unknown'
  ) {
    super(
      dispatch === 'not_dispatched' ? 'pre_acceptance' : 'unknown',
      'The managed model attempt could not complete.'
    );
    this.name = 'ManagedAttemptError';
  }
}

export interface ManagedAttemptModelOptions {
  readonly modelId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly stepIndex: number;
  /** M06 supplies the trusted main-process authenticated transport. No provider key here. */
  readonly sendAttempt: (request: ManagedAttemptRequest, signal: AbortSignal) => Promise<Response>;
  readonly onDiagnostic?: (diagnostic: ManagedAttemptDiagnostic) => void;
}

function withAbort<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ManagedAttemptError('attempt_outcome_unknown', 'unknown'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

function requestFields(
  options: Pick<ManagedAttemptModelOptions, 'modelId' | 'attemptId' | 'stepIndex'>,
  call: LanguageModelV4CallOptions
) {
  // SDK prompt metadata may contain price/routing diagnostics from earlier calls.
  // Strip those; carry only the signed thinking continuation and semantic content.
  const prompt = call.prompt.map(({ role, content }) => ({
    role,
    content:
      typeof content === 'string'
        ? content
        : content.map((part) => {
            const { providerOptions, ...semantic } = part;
            if (part.type === 'tool-call') {
              if (part.providerExecuted)
                throw new ManagedAttemptError('validation_error', 'not_dispatched');
              const { providerExecuted: _ignored, ...toolCall } = semantic as typeof part;
              return toolCall;
            }
            if (part.type === 'reasoning') {
              const signature = managedThinkingMetadataSchema.strip().safeParse(providerOptions);
              return {
                ...semantic,
                ...(signature.success
                  ? {
                      providerOptions: signature.data,
                    }
                  : {}),
              };
            }
            return semantic;
          }),
  }));
  return {
    version: 1,
    attemptId: options.attemptId,
    stepIndex: options.stepIndex,
    modelId: options.modelId,
    prompt,
    maxOutputTokens: call.maxOutputTokens,
    reasoning: call.reasoning,
    tools: call.tools,
    toolChoice: call.toolChoice,
  };
}

function checkedRequest<T>(parsed: { success: true; data: T } | { success: false }): T {
  if (
    !parsed.success ||
    new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > MANAGED_ATTEMPT_MAX_BYTES
  )
    throw new ManagedAttemptError('validation_error', 'not_dispatched');
  return parsed.data;
}

async function* events(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new ManagedAttemptError('attempt_outcome_unknown', 'unknown');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let pending = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MANAGED_STREAM_MAX_BYTES) throw new Error('Stream limit');
      pending += decoder.decode(value, { stream: true });
      for (;;) {
        const end = pending.indexOf('\n');
        if (end < 0) break;
        const row = pending.slice(0, end);
        pending = pending.slice(end + 1);
        yield managedAttemptEventSchema.parse(JSON.parse(row));
      }
    }
    pending += decoder.decode();
    if (pending !== '') throw new Error('Truncated stream');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A streaming provider adapter, never a turn loop and never a tool executor. */
export function createManagedAttemptModel(options: ManagedAttemptModelOptions): LanguageModelV4 {
  return createManagedStreamModel({
    ...options,
    requestFor: (call) =>
      checkedRequest(
        managedAttemptRequestSchema.safeParse({
          ...requestFields(options, call),
          runId: options.runId,
        })
      ),
  });
}
export interface ManagedSetupAttemptModelOptions
  extends Omit<ManagedAttemptModelOptions, 'runId' | 'sendAttempt'> {
  readonly operationId: string;
  readonly sendAttempt: (
    request: ManagedSetupAttemptRequest,
    signal: AbortSignal
  ) => Promise<Response>;
}
export function createManagedSetupAttemptModel(
  options: ManagedSetupAttemptModelOptions
): LanguageModelV4 {
  return createManagedStreamModel({
    ...options,
    requestFor: (call) =>
      checkedRequest(
        managedSetupAttemptRequestSchema.safeParse({
          ...requestFields(options, call),
          subject: { kind: 'agent_setup', operationId: options.operationId },
        })
      ),
  });
}
function createManagedStreamModel<T>(
  options: Pick<ManagedAttemptModelOptions, 'modelId' | 'attemptId' | 'onDiagnostic'> & {
    requestFor(call: LanguageModelV4CallOptions): T;
    sendAttempt(request: T, signal: AbortSignal): Promise<Response>;
  }
): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'worksmith-managed',
    modelId: options.modelId,
    // No media is offered by this ticket. Preserve URLs for local rejection rather
    // than letting the SDK download arbitrary caller media before validation.
    supportedUrls: { '*/*': [/.*/] },
    doGenerate() {
      throw new ManagedAttemptError('stream_required', 'not_dispatched');
    },
    async doStream(call) {
      const abort = new AbortController();
      const signal = call.abortSignal
        ? AbortSignal.any([call.abortSignal, abort.signal])
        : abort.signal;
      signal.throwIfAborted();
      const input = options.requestFor(call);
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await withAbort(options.sendAttempt(input, signal), signal);
      } catch {
        throw new ManagedAttemptError('attempt_outcome_unknown', 'unknown');
      }
      if (!response.ok) {
        // Service errors are tiny; do not buffer a proxy HTML/error page or reflect it.
        const body = response.body?.getReader();
        let size = 0;
        let encoded = '';
        try {
          for (;;) {
            const row = body ? await withAbort(body.read(), signal) : undefined;
            if (!row || row.done) break;
            size += row.value.byteLength;
            if (size > 8_192) throw new Error('Error limit');
            encoded += new TextDecoder().decode(row.value);
          }
          const error = managedAttemptErrorSchema.parse(JSON.parse(encoded));
          if (error.diagnostic) {
            try {
              options.onDiagnostic?.(error.diagnostic);
            } catch {}
          }
          throw new ManagedAttemptError(error.error, error.dispatch);
        } catch (error) {
          if (error instanceof ManagedAttemptError) throw error;
          throw new ManagedAttemptError('attempt_outcome_unknown', 'unknown');
        } finally {
          await body?.cancel().catch(() => {});
        }
      }
      if (response.headers.get('content-type') !== 'application/x-ndjson') {
        await response.body?.cancel();
        throw new ManagedAttemptError('attempt_outcome_unknown', 'unknown');
      }
      const iterator = events(response, signal);
      let finish: LanguageModelV4StreamPart | undefined;
      let completed = false;
      // Whether the provider streamed anything the model actually generated.
      // The service separately verifies whole-request rejection; this guard
      // prevents a contradictory refusal after content from claiming no spend.
      let streamed = false;
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        async pull(sink) {
          try {
            for (;;) {
              const next = await iterator.next();
              if (next.done) {
                if (!completed || !finish) throw new Error('Missing completion');
                sink.enqueue(finish);
                sink.close();
                return;
              }
              const event = next.value;
              // `attempt_refused` is the service saying the provider declined the
              // whole request before generating: a pre-acceptance failure the turn
              // loop may retry, not an outcome nobody can account for.
              if (event.type === 'error')
                throw new ManagedAttemptError(
                  event.code,
                  event.code === 'attempt_refused' && !streamed ? 'not_dispatched' : 'unknown'
                );
              if (event.type === 'diagnostic') {
                if (completed || event.diagnostic.attemptId !== options.attemptId)
                  throw new Error('Invalid completion');
                completed = event.diagnostic.state === 'completed';
                try {
                  options.onDiagnostic?.(event.diagnostic);
                } catch {}
                continue;
              }
              if (finish || completed) throw new Error('Data after finish');
              // Both ends parse the deliberate v4 subset. Missing token detail
              // remains undefined, which is the SDK's unknown-usage representation.
              const part = event.part as LanguageModelV4StreamPart;
              if (part.type === 'finish') {
                finish = part;
                continue;
              }
              // `stream-start` carries no generated content, so a refusal that
              // arrives after it is still a refusal before the first token.
              if (part.type !== 'stream-start') streamed = true;
              sink.enqueue(part);
              return;
            }
          } catch (error) {
            abort.abort();
            void iterator.return(undefined).catch(() => {});
            sink.error(
              error instanceof ManagedAttemptError
                ? error
                : new ManagedAttemptError('attempt_outcome_unknown', 'unknown')
            );
          }
        },
        cancel() {
          abort.abort();
          return iterator.return(undefined).then(() => {});
        },
      });
      return { stream };
    },
  };
}

/** Only a verified service refusal before dispatch can park a task for credit. */
export function isManagedCreditRefusal(cause: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (value instanceof ManagedAttemptError)
      return value.code === 'credit_exhausted' && value.dispatch === 'not_dispatched';
    if (typeof value !== 'object' || value === null || seen.has(value)) return false;
    seen.add(value);
    const wrapped = value as { cause?: unknown; errors?: unknown[] };
    return visit(wrapped.cause) || (Array.isArray(wrapped.errors) && wrapped.errors.some(visit));
  };
  return visit(cause);
}
