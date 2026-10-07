// THE COMPACTION TRIGGER, MEASURED (L5d).
//
// The trigger has been token-based since W1 (build-decisions §13), which fixed
// the message-count proxy. What it never became is CAPACITY-AWARE: the budget
// was one flat constant — 100 000 tokens at ratio 0.8 — applied to every model
// in the catalog. That constant is wrong in both directions at once, and the
// catalog says so out loud:
//
//   qwen2.5-coder (Ollama)  contextLimit  32 768 — the flat trigger (80 000)
//                                         is ABOVE the whole window, so
//                                         compaction never fires and the
//                                         provider 400s instead.
//   openai/gpt-5 (OpenRouter) contextLimit 400 000 — the flat trigger fires at
//                                         a fifth of capacity, paying for a
//                                         summarization dispatch on a
//                                         conversation with 320 000 tokens of
//                                         room left.
//
// So the budget is resolved from the SAME curated catalog the picker and the
// routing policy read (`model-output-limits.ts` does exactly this for the output
// ceiling), and the resolution is reported so a wrong trigger is diagnosable
// rather than mysterious.
//
// THE TRIGGER RESERVES OUTPUT HEADROOM. A ratio alone silently assumes the
// answer is small. On Sonnet 4.5 (200 000 window, 64 000 output ceiling) the
// 0.8 ratio leaves 40 000 tokens for a generation that is allowed to be 64 000
// — an overflow the trigger was supposed to prevent. The reserve makes the
// arithmetic honest: whatever is left after the model's own maximum generation
// is the most the prompt may ever be.

import { MODEL_CATALOG } from '@worksmith/protocol';

import { resolveMaxOutputTokens } from './model-output-limits.js';
import {
  DEFAULT_CONTEXT_LIMIT_TOKENS,
  DEFAULT_RETAIN_TOKENS,
  DEFAULT_TRIGGER_RATIO,
  type TurnCompactionOptions,
} from './turn-compaction.js';

/**
 * The window assumed for a model the curated catalog does not know (a
 * connection-supplied base URL, or a model added to a provider without an
 * entry).
 *
 * 32 768 is the smallest window in the catalog, chosen for the same reason
 * {@link DEFAULT_MAX_OUTPUT_TOKENS} is a floor rather than a frontier number: an
 * unknown model that is smaller than we assumed overflows, and an overflow is a
 * provider 400 that fails the whole attempt. Assuming too little only costs an
 * earlier compaction.
 */
export const UNKNOWN_MODEL_CONTEXT_LIMIT_TOKENS = 32_768;

/** Fraction of the window the retained verbatim tail is allowed to occupy. */
export const RETAIN_RATIO = 0.1;
/** The retained tail never shrinks below this, however small the window. */
export const MIN_RETAIN_TOKENS = 2_000;
/** …and never grows past this, however large. Beyond it the tail IS the context. */
export const MAX_RETAIN_TOKENS = 32_000;

const CATALOG_CONTEXT_LIMITS: ReadonlyMap<string, number> = new Map(
  MODEL_CATALOG.flatMap((entry) =>
    entry.contextLimit === undefined
      ? []
      : [[`${entry.providerId}/${entry.modelId}`, entry.contextLimit] as const]
  )
);

/** Where the resolved window came from. Reported, never inferred by the reader. */
export type ContextLimitSource = 'caller' | 'catalog' | 'unknown_model_floor';

export interface ResolvedCompactionBudget {
  /** The model's whole context window, in estimated tokens. */
  readonly contextLimitTokens: number;
  /** The absolute prompt size at which compaction engages. */
  readonly triggerTokens: number;
  /** How much of the newest surface stays verbatim. */
  readonly retainTokens: number;
  /** Held back for the model's own maximum generation — never spent on prompt. */
  readonly reservedOutputTokens: number;
  readonly limitSource: ContextLimitSource;
}

/**
 * The context window for one provider/model pair.
 *
 * Keyed on the PAIR for the reason `resolveMaxOutputTokens` is: the same family
 * appears under several providers (native Anthropic, Bedrock, OpenRouter) and
 * their windows differ — `openai/gpt-5` on OpenRouter is 400 000 while
 * `openai.gpt-oss-120b-1:0` on Bedrock is 128 000.
 */
export function resolveContextLimitTokens(model: {
  readonly providerId: string;
  readonly modelId: string;
}): { readonly tokens: number; readonly source: ContextLimitSource } {
  const known = CATALOG_CONTEXT_LIMITS.get(`${model.providerId}/${model.modelId}`);
  return known === undefined
    ? { tokens: UNKNOWN_MODEL_CONTEXT_LIMIT_TOKENS, source: 'unknown_model_floor' }
    : { tokens: known, source: 'catalog' };
}

/**
 * The compaction budget for one turn's routed model.
 *
 * `overrides` is the caller's word and wins outright: `RunAgentTurnOptions.compaction`
 * exists so a host that knows better than the catalog can say so, and a
 * "measured" default that quietly overrode an explicit number would make that
 * option a lie.
 */
export function resolveCompactionBudget(input: {
  readonly providerId: string;
  readonly modelId: string;
  readonly overrides?: TurnCompactionOptions;
}): ResolvedCompactionBudget {
  const overrides = input.overrides;
  const measured = resolveContextLimitTokens(input);
  const limitSource: ContextLimitSource =
    overrides?.contextLimitTokens === undefined ? measured.source : 'caller';
  const contextLimitTokens = overrides?.contextLimitTokens ?? measured.tokens;
  const reservedOutputTokens = Math.min(
    resolveMaxOutputTokens(input),
    // A pathological catalog row (output ceiling at or above the window) must
    // not drive the trigger to zero and compact every single turn.
    Math.floor(contextLimitTokens / 2)
  );
  const ratio = overrides?.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  const triggerTokens =
    overrides?.triggerTokens ??
    Math.max(
      1,
      Math.min(Math.floor(contextLimitTokens * ratio), contextLimitTokens - reservedOutputTokens)
    );
  const retainTokens =
    overrides?.retainTokens ??
    Math.min(
      MAX_RETAIN_TOKENS,
      Math.max(MIN_RETAIN_TOKENS, Math.floor(contextLimitTokens * RETAIN_RATIO))
    );
  return {
    contextLimitTokens,
    // A tail worth more than the trigger would make every compaction a no-op
    // (`selectCompactionCut` would keep everything), so the tail yields.
    retainTokens: Math.min(retainTokens, Math.max(1, Math.floor(triggerTokens / 2))),
    triggerTokens,
    reservedOutputTokens,
    limitSource,
  };
}

/** The budget as `createTurnCompactionHooks` takes it. */
export function compactionOptionsFor(budget: ResolvedCompactionBudget): TurnCompactionOptions {
  return {
    contextLimitTokens: budget.contextLimitTokens,
    triggerTokens: budget.triggerTokens,
    retainTokens: budget.retainTokens,
    forcedLimitTokens: Math.max(
      budget.triggerTokens,
      budget.contextLimitTokens - budget.reservedOutputTokens
    ),
  };
}

/** The budget every composition falls back to when no model is known at all. */
export const FALLBACK_COMPACTION_BUDGET: ResolvedCompactionBudget = {
  contextLimitTokens: DEFAULT_CONTEXT_LIMIT_TOKENS,
  triggerTokens: Math.floor(DEFAULT_CONTEXT_LIMIT_TOKENS * DEFAULT_TRIGGER_RATIO),
  retainTokens: DEFAULT_RETAIN_TOKENS,
  reservedOutputTokens: 0,
  limitSource: 'unknown_model_floor',
};
