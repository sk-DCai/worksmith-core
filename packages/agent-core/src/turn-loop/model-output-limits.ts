import { MODEL_CATALOG } from '@worksmith/protocol';

/**
 * Per-generation output ceiling for a model the curated catalog does not know
 * (a connection-supplied base-URL endpoint, or a model added to a provider
 * without a catalog entry).
 *
 * 8 192 is chosen as the floor that essentially every currently shipping chat
 * model accepts: it fits inside the smallest context window in the catalog
 * (32 768) with room for a real prompt, and it is at or below the documented
 * output cap of every small/local model we can be routed to. It is deliberately
 * NOT a frontier-model number — an unknown model that rejects `max_tokens`
 * larger than its own cap fails the whole attempt with a provider 400, so the
 * unknown case has to be conservative. Known models are not held to it: every
 * catalog entry carries its own, much larger, `maxOutputTokens`.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

const CATALOG_OUTPUT_LIMITS: ReadonlyMap<string, number> = new Map(
  MODEL_CATALOG.flatMap((entry) =>
    entry.maxOutputTokens === undefined
      ? []
      : [[`${entry.providerId}/${entry.modelId}`, entry.maxOutputTokens] as const]
  )
);

/**
 * The output ceiling for one provider/model pair. Keyed on the PAIR, never on
 * the model id alone: the same family appears under several providers in the
 * catalog (native Anthropic, Bedrock, OpenRouter) and their ceilings differ.
 */
export function resolveMaxOutputTokens(model: {
  readonly providerId: string;
  readonly modelId: string;
}): number {
  return (
    CATALOG_OUTPUT_LIMITS.get(`${model.providerId}/${model.modelId}`) ?? DEFAULT_MAX_OUTPUT_TOKENS
  );
}
