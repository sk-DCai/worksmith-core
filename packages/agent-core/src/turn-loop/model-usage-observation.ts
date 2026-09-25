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

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function finishAccounting(
  metadata: unknown,
  provider: string,
  writes: number | undefined
): {
  readonly cacheWriteTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly cacheWrite1hBasis?: 'provider-usage' | 'request-breakpoints';
  readonly cacheWriteTtlUnknown?: boolean;
  readonly routeReportedCostMicrocents?: number;
} {
  const root = object(metadata);
  const openrouter = provider.startsWith('openrouter') ? object(root?.openrouter) : undefined;
  const anthropicUsage = provider.startsWith('anthropic')
    ? object(object(root?.anthropic)?.usage)
    : undefined;
  const cacheCreation = object(anthropicUsage?.cache_creation);
  const rawOneHour = cacheCreation?.ephemeral_1h_input_tokens;
  const oneHour = validCount(rawOneHour);
  const invalidSplit =
    rawOneHour !== undefined && (oneHour === undefined || writes === undefined || oneHour > writes);
  const marker = object(root?.worksmith);
  const selectedOneHour = provider.startsWith('anthropic') && marker?.cacheTtl === '1h';
  const uniformOneHour = selectedOneHour && marker?.uniformOneHourWrites === true;
  const requiresTtlBreakdown = marker?.requiresTtlBreakdown === true;
  const cacheWriteTtlUnknown =
    invalidSplit ||
    (oneHour === undefined && ((selectedOneHour && !uniformOneHour) || requiresTtlBreakdown));
  const cacheWrite1hTokens = invalidSplit
    ? undefined
    : (oneHour ?? (uniformOneHour ? writes : undefined));
  const cacheWrite1hBasis =
    cacheWrite1hTokens === undefined
      ? undefined
      : oneHour === undefined
        ? ('request-breakpoints' as const)
        : ('provider-usage' as const);
  const usd = openrouter?.reportedCostUsd;
  const microcents =
    typeof usd === 'number' && Number.isFinite(usd) && usd >= 0
      ? Math.round(usd * 100_000_000)
      : undefined;
  return {
    ...(validCount(openrouter?.cacheWriteTokens) === undefined
      ? {}
      : { cacheWriteTokens: validCount(openrouter?.cacheWriteTokens) }),
    ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens }),
    ...(cacheWrite1hBasis === undefined ? {} : { cacheWrite1hBasis }),
    ...(cacheWriteTtlUnknown ? { cacheWriteTtlUnknown: true } : {}),
    ...(microcents === undefined || !Number.isSafeInteger(microcents)
      ? {}
      : { routeReportedCostMicrocents: microcents }),
  };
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
      const finish = async (
        tokens = missingTokens(),
        responseSucceeded = false,
        accounting: ReturnType<typeof finishAccounting> = {}
      ): Promise<void> => {
        if (finished) return;
        finished = true;
        const oneHourSplit =
          accounting.cacheWrite1hTokens !== undefined &&
          typeof tokens.cacheWrite === 'number' &&
          accounting.cacheWrite1hTokens <= tokens.cacheWrite
            ? accounting.cacheWrite1hTokens
            : undefined;
        const observation: ModelUsageObservation = {
          phase: 'finish',
          finishedAt: new Date(now()).toISOString(),
          tokens,
          usageReported: Object.values(tokens).some((value) => typeof value === 'number'),
          responseSucceeded,
          ...(oneHourSplit === undefined ? {} : { cacheWrite1hTokens: oneHourSplit }),
          ...(oneHourSplit === undefined || accounting.cacheWrite1hBasis === undefined
            ? {}
            : { cacheWrite1hBasis: accounting.cacheWrite1hBasis }),
          ...(accounting.routeReportedCostMicrocents === undefined
            ? {}
            : { routeReportedCostMicrocents: accounting.routeReportedCostMicrocents }),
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
                const accounting = finishAccounting(
                  chunk.providerMetadata,
                  model.provider,
                  validCount(chunk.usage.inputTokens.cacheWrite)
                );
                const routeWrites = model.provider.startsWith('openrouter')
                  ? accounting.cacheWriteTokens
                  : undefined;
                const noCache = validCount(chunk.usage.inputTokens.noCache);
                const validRouteWrites =
                  routeWrites !== undefined && noCache !== undefined && routeWrites <= noCache
                    ? routeWrites
                    : undefined;
                // These are the SDK v4 fields used to construct inputTokenDetails
                // and outputTokenDetails; capture before SDK tool execution finishes.
                await finish(
                  {
                    uncached:
                      validRouteWrites === undefined || noCache === undefined
                        ? count(chunk.usage.inputTokens.noCache)
                        : count(noCache - validRouteWrites),
                    ...(model.provider === 'amazon-bedrock'
                      ? bedrockCacheCounts(chunk.usage.raw)
                      : {
                          cacheRead: count(chunk.usage.inputTokens.cacheRead),
                          cacheWrite: accounting.cacheWriteTtlUnknown
                            ? 'not-reported'
                            : validRouteWrites === undefined
                              ? count(chunk.usage.inputTokens.cacheWrite)
                              : count(validRouteWrites),
                        }),
                    output: count(chunk.usage.outputTokens.total),
                    reasoning: count(chunk.usage.outputTokens.reasoning),
                  },
                  chunk.finishReason.unified !== 'error',
                  accounting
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
