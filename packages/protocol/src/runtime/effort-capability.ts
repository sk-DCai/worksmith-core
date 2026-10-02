import { z } from 'zod';

/**
 * Per-family effort reconciliation (W2). The renderer surfaces a single 5-level
 * effort vocabulary, but each provider family exposes a different reasoning
 * control: OpenAI a 4-level enum, Anthropic a thinking-budget token count,
 * Gemini a thinking-budget token count, and some models no reasoning control at
 * all. This module owns the canonical effort enum plus a pure mapper from a
 * renderer effort choice to the correct per-family provider-option field, so the
 * catalog and the run wiring never hand-map (and never silently mis-send).
 *
 * models.dev integration is DEFERRED; the static catalog in
 * providers/model-catalog.ts is the W2 single source for the picker and
 * capabilitiesByModelId, and it references the enums defined here.
 */

/** The renderer's 5-level effort vocabulary, owned canonically by the protocol. */
export const EFFORT_IDS = ['light', 'medium', 'high', 'extra-high', 'ultra'] as const;
export const effortIdSchema = z.enum(EFFORT_IDS);
export type EffortId = z.infer<typeof effortIdSchema>;

/**
 * The reasoning control a model family exposes. Keyed to how the per-family
 * provider option is shaped (see runtime/provider-descriptor.ts):
 * - `none`             — no reasoning control; effort is dropped.
 * - `openai-effort`    — a 4-level reasoningEffort enum.
 * - `bedrock-openai-effort` — GPT-6 Sol's Converse reasoning.effort enum.
 * - `bedrock-anthropic-effort` — Claude Opus 5.5's adaptive-thinking effort
 *   on Bedrock (effort is its only reasoning control).
 * - `anthropic-budget` — a reasoningBudgetTokens count.
 * - `gemini-budget`    — a thinkingBudget count.
 */
export const REASONING_CONTROLS = [
  'none',
  'openai-effort',
  'bedrock-openai-effort',
  'bedrock-anthropic-effort',
  'anthropic-budget',
  'gemini-budget',
] as const;
export const reasoningControlSchema = z.enum(REASONING_CONTROLS);
export type ReasoningControl = z.infer<typeof reasoningControlSchema>;

/** OpenAI's 4-level reasoning effort, mirroring openAIProviderOptionsSchema. */
export type OpenAiReasoningEffort = 'minimal' | 'low' | 'medium' | 'high';

/** GPT-6 Sol Converse efforts, verified live on Bedrock 2026-09-24. */
export const BEDROCK_SOL_REASONING_EFFORTS = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type BedrockSolReasoningEffort = (typeof BEDROCK_SOL_REASONING_EFFORTS)[number];
const BEDROCK_SOL_EFFORT_BY_ID: Readonly<Record<EffortId, BedrockSolReasoningEffort>> = {
  light: 'low',
  medium: 'medium',
  high: 'high',
  'extra-high': 'xhigh',
  ultra: 'max',
};

/** Claude Opus 5.5 efforts on Bedrock, verified live 2026-09-28 (M-1). No 'none': thinking can't be disabled. */
export const BEDROCK_ANTHROPIC_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type BedrockAnthropicReasoningEffort = (typeof BEDROCK_ANTHROPIC_REASONING_EFFORTS)[number];
const BEDROCK_ANTHROPIC_EFFORT_BY_ID: Readonly<Record<EffortId, BedrockAnthropicReasoningEffort>> =
  {
    light: 'low',
    medium: 'medium',
    high: 'high',
    'extra-high': 'xhigh',
    ultra: 'max',
  };

/**
 * The per-family option produced from a renderer effort. Exactly one field is
 * populated, matching the control's provider-option shape; `none` yields an
 * empty object so callers thread nothing.
 */
export type EffortProviderOption =
  | Record<string, never>
  | { readonly reasoningEffort: OpenAiReasoningEffort | BedrockSolReasoningEffort }
  | { readonly reasoningBudgetTokens: number }
  | { readonly thinkingBudget: number };

/** Renderer 5-level effort → OpenAI 4-level reasoningEffort enum. */
const OPENAI_EFFORT_BY_ID: Readonly<Record<EffortId, OpenAiReasoningEffort>> = {
  light: 'low',
  medium: 'medium',
  high: 'high',
  'extra-high': 'high',
  ultra: 'high',
};

/**
 * Renderer 5-level effort → a thinking-budget token count. Shared by the two
 * budget families (Anthropic and Gemini); the field name differs, the ladder
 * does not. `light` is a deliberately low floor, `ultra` the ceiling.
 */
export const BUDGET_TOKENS_BY_ID: Readonly<Record<EffortId, number>> = {
  light: 2_048,
  medium: 8_192,
  high: 16_384,
  'extra-high': 32_768,
  ultra: 65_536,
};

/**
 * Pure mapper: a renderer effort choice + a model's reasoning control → the
 * per-family provider-option field. `none` returns `{}`.
 */
export function mapEffortToProviderOption(
  effort: EffortId,
  control: ReasoningControl
): EffortProviderOption {
  switch (control) {
    case 'bedrock-openai-effort':
      return { reasoningEffort: BEDROCK_SOL_EFFORT_BY_ID[effort] };
    case 'bedrock-anthropic-effort':
      return { reasoningEffort: BEDROCK_ANTHROPIC_EFFORT_BY_ID[effort] };
    case 'openai-effort':
      return { reasoningEffort: OPENAI_EFFORT_BY_ID[effort] };
    case 'anthropic-budget':
      return { reasoningBudgetTokens: BUDGET_TOKENS_BY_ID[effort] };
    case 'gemini-budget':
      return { thinkingBudget: BUDGET_TOKENS_BY_ID[effort] };
    case 'none':
      return {};
    default: {
      const exhaustive: never = control;
      return exhaustive;
    }
  }
}
