import { type ModelMessage, pruneMessages } from 'ai';

import { estimateMessageTokens } from './token-estimate.js';

const DEPRECATED_TOOL_NAMES = new Set(['COMPOSIO_CONNECT_APP']);
const DEFAULT_MAX_MESSAGES = 32;
const DEFAULT_HEAD_MESSAGES = 4;
const DEFAULT_TAIL_MESSAGES = 18;
const DEFAULT_TOOL_RETENTION_MESSAGES = 18;

/**
 * The tool names a turn offers the model: every registered tool except the
 * deprecated ones, and the SAME list on every step of the turn (L2-3).
 *
 * `activeTools` changes the tool definitions the SDK sends, so a list that
 * moved between steps broke the provider's cached prompt prefix mid-turn. This
 * used to be step-dependent: a progressive-disclosure filter (withhold a tool
 * until `tool_load` handed it over) and a hook that hid `request_user_*` after
 * first use. Neither mechanism exists in this product — `tool_search` and
 * `tool_load` were never built (F-27, F-76) and the real question tool is
 * `ask_user` — so both only ever subtracted. A future disclosure mechanism must
 * keep the definitions constant and refuse at execution instead.
 */
export function selectTaskActiveToolNames(input: {
  readonly availableToolNames: readonly string[];
}): string[] {
  return input.availableToolNames.filter((name) => !DEPRECATED_TOOL_NAMES.has(name));
}

/**
 * L2-4: this cut no longer runs on every step — the step surface is append-only
 * (`turn-checkpoint.ts`). It survives only as the structural cut inside
 * `createDefaultCompactionHooks`, a composition-level hook production does not
 * use.
 *
 * THE TRIGGER IS TOKENS (plan §3.2-6; build-decisions §13 as corrected
 * 2026-08-20).
 *
 * This function used to engage on `messages.length <= retention` — "more than 18
 * messages" — which is a proxy for context pressure that is wrong in both
 * directions at once: forty one-line exchanges tripped a cut that saved nothing
 * and cost the model its history, while three messages carrying a 200 KB tool
 * result did not trip it at all, which is the only case that actually overflows.
 * The message-count budgets below survive as the SHAPE of the cut; what decides
 * whether to cut at all is the estimated token weight of the surface.
 */
const DEFAULT_STEP_TRIGGER_TOKENS = 60_000;

/**
 * The count bound, DEMOTED rather than deleted — and the reason is a risk the
 * token trigger alone would have taken silently.
 *
 * Neither bound is capacity-aware: nothing in this package knows the routed
 * model's context window (that arrives with W4's catalog, which is where the
 * donor reads it from too). So while `DEFAULT_STEP_TRIGGER_TOKENS` is the right
 * rule for the 100K–200K models this product routes to, removing the count
 * bound outright would leave a small-window model — a local Ollama build, say —
 * with no structural bound at all until 60K tokens, seven times past where it
 * overflows. It used to have one at 18 messages.
 *
 * 400 is therefore a backstop, not a rule: far above the point where the old
 * bound was cutting healthy conversations, and far below "unbounded". The
 * honest statement is that a capacity-aware trigger is the real fix and it is
 * W4's; until then a surface that is enormous by EITHER measure gets cut.
 */
const DEFAULT_STEP_MESSAGE_CEILING = 400;

export function prepareStepMessages<T>(
  messages: readonly T[],
  options: {
    readonly maxMessages?: number;
    readonly headMessages?: number;
    readonly tailMessages?: number;
    readonly toolRetentionMessages?: number;
    /** Estimated-token weight this engages at. `0` means "already decided; cut". */
    readonly triggerTokens?: number;
    /** The count backstop. `0` disables it, leaving the token trigger alone. */
    readonly messageCeiling?: number;
  } = {}
): readonly T[] {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const headMessages = options.headMessages ?? DEFAULT_HEAD_MESSAGES;
  const tailMessages = options.tailMessages ?? DEFAULT_TAIL_MESSAGES;
  const retention = options.toolRetentionMessages ?? DEFAULT_TOOL_RETENTION_MESSAGES;
  const triggerTokens = options.triggerTokens ?? DEFAULT_STEP_TRIGGER_TOKENS;
  const messageCeiling = options.messageCeiling ?? DEFAULT_STEP_MESSAGE_CEILING;
  // The floor stays a hard precondition: below the retention count there is
  // nothing this can do that is not simply deleting recent turns, whatever
  // either measure says.
  if (messages.length <= retention) return messages;
  const overCeiling = messageCeiling > 0 && messages.length >= messageCeiling;
  if (!overCeiling && estimateMessageTokens(messages) < triggerTokens) return messages;

  const pruned = pruneMessages({
    messages: [...messages] as unknown as ModelMessage[],
    reasoning: 'before-last-message',
    toolCalls: `before-last-${retention}-messages`,
    emptyMessages: 'remove',
  }) as unknown as readonly T[];
  if (pruned.length <= maxMessages) return pruned;

  return removeOrphanToolParts([...pruned.slice(0, headMessages), ...pruned.slice(-tailMessages)]);
}

function removeOrphanToolParts<T>(messages: readonly T[]): readonly T[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of messages) {
    for (const part of getContentParts(message)) {
      const id = getToolCallId(part);
      if (part.type === 'tool-call' && id) calls.add(id);
      if (part.type === 'tool-result' && id) results.add(id);
    }
  }
  const paired = new Set([...calls].filter((id) => results.has(id)));
  if (paired.size === calls.size && paired.size === results.size) return messages;

  return messages.flatMap((message): readonly T[] => {
    const parts = getContentParts(message);
    if (parts.length === 0) return [message];
    const nextParts = parts.filter((part) => {
      if (part.type !== 'tool-call' && part.type !== 'tool-result') return true;
      const id = getToolCallId(part);
      return id !== null && paired.has(id);
    });
    if (nextParts.length === parts.length) return [message];
    if (nextParts.length === 0) return [];
    return [{ ...(message as object), content: nextParts } as T];
  });
}

function getContentParts(message: unknown): Array<Record<string, unknown>> {
  if (message === null || typeof message !== 'object') return [];
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return [];
  return content.filter(
    (part): part is Record<string, unknown> =>
      part !== null && typeof part === 'object' && !Array.isArray(part)
  );
}

function getToolCallId(part: Record<string, unknown>): string | null {
  return typeof part.toolCallId === 'string' && part.toolCallId.length > 0 ? part.toolCallId : null;
}
