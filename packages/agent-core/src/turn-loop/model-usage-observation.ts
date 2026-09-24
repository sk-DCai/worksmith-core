import { MODEL_USAGE_FRAGMENT_LIMIT, type RunUsageTokens } from '@worksmith/protocol';
import type { LanguageModelMiddleware } from 'ai';
import { canonicalHash } from './canonical-hash.js';
import { ModelDispatchError } from './model-dispatch-error.js';
import type { ModelStepInput, ModelUsageObservation, RunAgentTurnError } from './types.js';

export class ModelUsageFragmentLimitError extends ModelDispatchError {
  readonly diagnostics: NonNullable<RunAgentTurnError['fragmentLimit']>;

  constructor(total: number) {
    super(
      'pre_acceptance',
      `Model usage supports at most ${MODEL_USAGE_FRAGMENT_LIMIT} total fragments, including tools; received ${total}.`
    );
    if (!Number.isSafeInteger(total) || total <= MODEL_USAGE_FRAGMENT_LIMIT) {
      throw new RangeError('Fragment refusal requires a count above the limit');
    }
    this.name = 'ModelUsageFragmentLimitError';
    this.diagnostics = Object.freeze({
      limit: MODEL_USAGE_FRAGMENT_LIMIT,
      instructionCount: total - 1,
      toolCount: 1,
      totalCount: total,
    });
  }
}

/** Refuse direct/resumed metadata before provider resolution, spend, or usage writes. */
export function assertModelUsageFragmentLimit(
  input: Pick<ModelStepInput, 'instructionFragments'>
): void {
  const total = (input.instructionFragments?.length ?? 1) + 1;
  if (total > MODEL_USAGE_FRAGMENT_LIMIT) throw new ModelUsageFragmentLimitError(total);
}

const missingTokens = (): RunUsageTokens => ({
  uncached: 'not-reported',
  cacheRead: 'not-reported',
  cacheWrite: 'not-reported',
  output: 'not-reported',
  reasoning: 'not-reported',
});

function count(value: number | undefined): number | 'not-reported' {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 'not-reported';
}

function isOptionalRawCount(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

/** Validate only the two counters; unrelated Bedrock usage metadata is never read. */
function isBedrockCacheUsage(value: unknown): value is {
  readonly cacheReadInputTokens?: number | null;
  readonly cacheWriteInputTokens?: number | null;
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (!('cacheReadInputTokens' in value) || isOptionalRawCount(value.cacheReadInputTokens)) &&
    (!('cacheWriteInputTokens' in value) || isOptionalRawCount(value.cacheWriteInputTokens))
  );
}

function bedrockCacheCounts(raw: unknown): Pick<RunUsageTokens, 'cacheRead' | 'cacheWrite'> {
  // The adapter normalizes absent raw counters to zero. Preserve provider
  // presence here without changing the SDK's usage or billing calculations.
  return isBedrockCacheUsage(raw)
    ? {
        cacheRead: count(raw.cacheReadInputTokens ?? undefined),
        cacheWrite: count(raw.cacheWriteInputTokens ?? undefined),
      }
    : { cacheRead: 'not-reported', cacheWrite: 'not-reported' };
}

/** Hash SDK-normalized content, including binary attachments, without retaining content. */
async function wireHash(value: unknown): Promise<string> {
  return canonicalHash(
    JSON.parse(
      JSON.stringify(value, (_key, part: unknown) =>
        part instanceof Uint8Array ? Array.from(part) : part
      )
    )
  );
}

/** Does not modify a provider parameter, stream chunk, order, or retry policy. */
export function createModelUsageObservationMiddleware(
  input: ModelStepInput,
  now: () => number = Date.now
): LanguageModelMiddleware {
  assertModelUsageFragmentLimit(input);
  const observe = input.observeUsage;
  if (observe === undefined) throw new Error('Usage middleware requires an observer');
  return {
    specificationVersion: 'v4',
    wrapStream: async ({ params, doStream, model }) => {
      const system = params.prompt.filter((message) => message.role === 'system');
      const history = params.prompt.filter((message) => message.role !== 'system');
      const instructionsMatch = system.length === 1 && system[0]?.content === input.instructions;
      const instructions =
        instructionsMatch && input.instructionFragments
          ? input.instructionFragments
          : [{ name: 'instructions (opaque)', hash: await wireHash(system) }];
      const historyHashes = await Promise.all(history.map(wireHash));
      const fragments = [
        ...instructions,
        // Compare the active wire roster; inactive registered tools cannot break this prefix.
        {
          name: 'tools',
          hash: await wireHash({
            tools: params.tools ?? [],
            toolChoice: params.toolChoice ?? null,
          }),
        },
      ];
      const historyPrefixHash = await canonicalHash(historyHashes);
      const startedAt = new Date(now()).toISOString();
      await observe({
        phase: 'dispatch',
        startedAt,
        fragments,
        historyHashes,
        historyPrefixHash,
        ...(input.toolDefinitionHash ? { toolDefinitionHash: input.toolDefinitionHash } : {}),
      });
      let finished = false;
      const finish = async (tokens = missingTokens(), responseSucceeded = false): Promise<void> => {
        if (finished) return;
        finished = true;
        const observation: ModelUsageObservation = {
          phase: 'finish',
          finishedAt: new Date(now()).toISOString(),
          tokens,
          usageReported: Object.values(tokens).some((value) => typeof value === 'number'),
          responseSucceeded,
        };
        await observe(observation);
      };
      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        result = await doStream();
      } catch (error) {
        await finish();
        throw error;
      }
      const reader = result.stream.getReader();
      let cancelled = false;
      return {
        ...result,
        stream: new ReadableStream({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (cancelled) return;
              if (next.done) {
                await finish();
                if (!cancelled) controller.close();
                return;
              }
              const chunk = next.value;
              if (chunk.type === 'finish') {
                // These are the SDK v4 fields used to construct inputTokenDetails
                // and outputTokenDetails; capture before SDK tool execution finishes.
                await finish(
                  {
                    uncached: count(chunk.usage.inputTokens.noCache),
                    ...(model.provider === 'amazon-bedrock'
                      ? bedrockCacheCounts(chunk.usage.raw)
                      : {
                          cacheRead: count(chunk.usage.inputTokens.cacheRead),
                          cacheWrite: count(chunk.usage.inputTokens.cacheWrite),
                        }),
                    output: count(chunk.usage.outputTokens.total),
                    reasoning: count(chunk.usage.outputTokens.reasoning),
                  },
                  chunk.finishReason.unified !== 'error'
                );
              }
              if (!cancelled) controller.enqueue(chunk);
            } catch (error) {
              if (cancelled) return;
              controller.error(error);
              try {
                await finish();
              } finally {
                // An observation/storage failure must not leave the provider
                // running behind a stream the SDK can no longer consume.
                await reader.cancel(error).catch(() => undefined);
              }
            }
          },
          async cancel(reason) {
            cancelled = true;
            try {
              await finish();
            } finally {
              await reader.cancel(reason);
            }
          },
        }),
      };
    },
  };
}
