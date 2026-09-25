// Provenance: adapted from deepseek-harness@47f943859b
// `packages/compaction/compaction-basic/src/region.ts:488-514`
// (`buildSummarizationInput` — the replayed cacheable prefix) and
// `src/summarizer.ts:31-67, :146-152` (the compaction directive delivered as the
// FINAL user message rather than as a summarizer system prompt). MIT,
// Copyright (c) 2026 DeepSeek — see docs/dev/THIRD_PARTY_PROVENANCE.md.
//
// THE PREFIX SHAPE, AND WHY IT IS THE WHOLE POINT (plan §3.2-6c).
//
// A summarization call is an auxiliary request in the middle of a conversation.
// Sent with its own system prompt and no tools it is a DIFFERENT prefix, so the
// provider's KV cache for this conversation is invalidated and the next real
// turn re-reads the entire context cold — the compaction that was supposed to
// save tokens has just spent them twice. Sent as the conversation's own system
// prompt, the conversation's own tools, and the region's own messages, with one
// instruction appended LAST, it is a genuine prefix of the request the provider
// already has warm.
//
// So the ORDER here is a cache contract, not a style: system, tools, region
// messages, instruction. Nothing may be inserted before the instruction.

import type { ProviderDescriptor } from '@worksmith/protocol';
import type { ModelMessage, ToolSet } from 'ai';

/** Bumped when the directive or the framing below changes — see `SUMMARY_ALGORITHM_VERSION`. */
export const SUMMARY_ALGORITHM_VERSION = 1;

/**
 * The compaction directive, delivered as the final user message.
 *
 * Structure-first (the donor's section list) because a checkpoint that another
 * model resumes from is read for facts, not prose: exact paths, exact errors,
 * exact decisions. The "never mention this request" and "do not call a tool"
 * rules are what keep the auxiliary call from leaking into the conversation it
 * is summarizing.
 */
export const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  '- If the conversation already contains an earlier checkpoint, do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into one consolidated summary under the same structure.',
].join('\n');

/**
 * The replayed conversation prefix a summarizer condenses.
 *
 * `instructions` and `tools` are the CONVERSATION'S OWN, reproduced rather than
 * replaced; `messages` already ends with the compaction instruction, so an
 * implementation dispatches exactly what it is handed and adds nothing.
 */
export interface HistorySummarizationRequest {
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly messages: readonly ModelMessage[];
  readonly modelId: string;
  /**
   * The conversation's own agent — the scope a production implementation
   * reserves spend and resolves credentials under.
   */
  readonly agentId: string;
  /**
   * The run that triggered this compaction, so its dispatch is attributed
   * rather than floating. A summarization is a BILLED provider call: left
   * unattributed it would be the one dispatch in the runtime with no row
   * pointing back at what caused it.
   */
  readonly runId: string;
  /**
   * The exact provider the conversation dispatches against, when the turn knows
   * it. An implementation that resolved its own would be free to summarize
   * through a DIFFERENT provider than the one it is warming the cache for, which
   * defeats the prefix shape this whole module exists to preserve.
   */
  readonly provider?: ProviderDescriptor;
  readonly abortSignal?: AbortSignal;
}

/**
 * The auxiliary dispatch seam.
 *
 * A PORT rather than a call into `ports.modelStepRunner`, deliberately: every
 * billable dispatch in this runtime is a durable attempt whose terminal is
 * `commitModelAttempt(nextCheckpoint)` (W0b's liability ledger reserves against
 * that lifecycle), and an auxiliary call has no right to write a turn
 * checkpoint. Naming the seam is what lets a composition decide how the summary
 * dispatch is reserved and billed instead of smuggling an unreserved provider
 * call through a lifecycle that was not shaped for it.
 *
 * Returns the summary. Throwing is legal and is treated as "no summary this
 * turn": compaction falls back to the model-free surface it already produced.
 */
export interface HistorySummarizerPort {
  summarize(request: HistorySummarizationRequest): Promise<string | HistorySummary>;
}

/**
 * A summary with its provenance, for the compaction record (L2-5): which
 * directive produced it, which auxiliary attempt dispatched it, and what that
 * call reported using. `usage` is absent when the provider reported none, never
 * invented as zero; the attempt was already reserved and settled on its own
 * lifecycle, so the record links it and never bills it again. A bare string is
 * a summary whose provenance nobody reported (test doubles, hermetic hosts).
 */
export interface HistorySummary {
  readonly text: string;
  readonly summaryVersion: number;
  readonly auxiliaryAttemptId?: string;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}

/** The summarizer's answer, with a bare string read as unreported provenance. */
export function asHistorySummary(value: string | HistorySummary): HistorySummary {
  return typeof value === 'string'
    ? { text: value, summaryVersion: SUMMARY_ALGORITHM_VERSION }
    : value;
}

/**
 * Build the prefix-shaped request for one region.
 *
 * The instruction is appended LAST and nothing else is inserted, so the call is
 * a genuine prefix of the conversation's own request (see the header).
 */
export function buildSummarizationRequest(input: {
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly regionMessages: readonly ModelMessage[];
  readonly modelId: string;
  readonly agentId: string;
  readonly runId: string;
  readonly provider?: ProviderDescriptor;
  readonly abortSignal?: AbortSignal;
}): HistorySummarizationRequest {
  return {
    instructions: input.instructions,
    tools: input.tools,
    modelId: input.modelId,
    agentId: input.agentId,
    runId: input.runId,
    ...(input.provider ? { provider: input.provider } : {}),
    messages: [
      ...input.regionMessages,
      { role: 'user', content: COMPACTION_INSTRUCTION } satisfies ModelMessage,
    ],
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
  };
}
