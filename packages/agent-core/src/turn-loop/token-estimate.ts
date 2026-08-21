/**
 * The context-pressure estimator, in its own leaf module so every trigger in the
 * turn loop measures the SAME thing the same way.
 *
 * Four characters per token is the coarse industry rule. It is deliberately not
 * a tokenizer: a real one is per-provider, needs the model's vocabulary, and
 * would have to be right before any of the comparisons here mean anything. Every
 * comparison this feeds — the compaction trigger, the retained tail, the shrink
 * guard, the step-boundary cut — applies it to BOTH sides, so a systematic bias
 * cancels and only the ratios matter. What it must never be used for is a
 * provider-facing claim about token counts, which is the one thing a heuristic
 * cannot make.
 */
export function estimateMessageTokens(messages: ReadonlyArray<unknown>): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
}
