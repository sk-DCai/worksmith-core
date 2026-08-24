import { type ModelMessage, pruneMessages } from 'ai';

import { estimateMessageTokens } from './token-estimate.js';

const INITIAL_READ_TOOL_NAMES = new Set([
  'tool_search',
  'tool_load',
  'COMPOSIO_MANAGE_CONNECTIONS',
  'COMPOSIO_WAIT_FOR_CONNECTIONS',
  'COMPOSIO_SEARCH_TOOLS',
  'COMPOSIO_GET_TOOL_SCHEMAS',
  'COMPOSIO_MULTI_EXECUTE_TOOL',
  'COMPOSIO_LIST_TRIGGER_TYPES',
  'COMPOSIO_LIST_TRIGGERS',
  'COMPOSIO_LIST_ACTIVE_TRIGGERS',
  'COMPOSIO_CREATE_TRIGGER',
  'COMPOSIO_ENABLE_TRIGGER',
  'ls',
  'glob',
  'grep',
  'read',
  'stat',
  'preview',
  'memory_search',
  'memory_read',
  'digest_search',
  'messages_search',
  'result_read',
  'load_skill',
  'skill_file_read',
  'request_user_approval',
  'request_user_input',
  'spawn_subagent',
]);

/**
 * W3: the tools the local composition builds are ALWAYS active. Their use is
 * governed by the permission gate (evaluate → allow/ask/deny at the tool
 * lifecycle), not by progressive tool disclosure — and the production W3
 * composition ships ONLY these tools, with no tool_search/tool_load wired, so
 * filtering them out would expose an empty active-tool set to a live model and
 * make a gated write unreachable (caught by the S8 live drive).
 *
 * `shell.run` and `web.fetch` belong here for the same reason and not because
 * they are safe: being gated hard is not the same as being reachable, and a
 * tool the composition builds but this list omits is one the model never sees
 * at all.
 *
 * The two capability tools carry the most weight of any name in this set: they
 * are the ENTIRE model-facing surface of every connected app, so omitting them
 * would make every connected app unreachable at once, silently, with the
 * catalog and the permission gate both working perfectly behind them.
 *
 * F-76: this list is no longer what makes a local tool reachable — see
 * {@link DEFERRAL_MECHANISM_TOOL_NAMES}. It survives because it is still the
 * correct INITIAL set for a composition that does ship the mechanism, and the
 * fix must not decide that question by deleting it.
 */
const INITIAL_LOCAL_TOOL_NAMES = new Set([
  'fs.read',
  'fs.write',
  'fs.edit',
  'fs.list',
  'fs.search',
  'fs.write_sheet',
  // W6's document operations. They carry the same `fs.read` / `fs.write`
  // permission keys the tools above do — reading a `.docx` is reading a file —
  // so they add reach, never a new door.
  'sheet.read',
  'doc.read',
  'doc.create',
  'pdf.read_text',
  'pdf.create',
  'shell.run',
  'web.fetch',
  'search_capabilities',
  'execute_capability',
]);

/**
 * The only two tools that can ever hand a withheld tool over mid-run, and the
 * precondition for calling any of this "deferral" at all.
 *
 * F-76 — THE CLASS, seventh sighting. Everything above is a ported mechanism:
 * progressive tool disclosure, where a large catalog is kept out of the model's
 * schema until `tool_search` finds a tool and `tool_load` activates it. Neither
 * tool has ever been built in this codebase (F-27; the system prompt now says
 * outright that the listed tools are the only ones that exist), so in THIS
 * product the filter had exactly one direction: it could remove a name from the
 * model's schema and nothing could ever put one back. A list of names that can
 * only subtract, maintained separately from the registry it subtracts from, is
 * a silent-omission machine — and it duly omitted `fs.write_sheet`, which
 * shipped implemented, wired, gated, unit-covered and uncallable.
 *
 * So the allow-lists now apply only where they can mean what they say: when the
 * composition ships the mechanism that can undo them. Nothing is weakened —
 * with `tool_search`/`tool_load` wired the gating is byte-for-byte what it was,
 * and the permission gate, which is what actually guards these tools, is not
 * involved here at all and never was. What changes is that a composition with
 * no way to un-defer a tool can no longer defer one forever by accident, which
 * makes the NEXT tool reachable by construction rather than by someone
 * remembering to edit this file.
 */
const DEFERRAL_MECHANISM_TOOL_NAMES = new Set(['tool_search', 'tool_load']);

const REPEAT_HOOK_TOOL_NAMES = new Set(['request_user_approval', 'request_user_input']);
const DEPRECATED_TOOL_NAMES = new Set(['COMPOSIO_CONNECT_APP']);
const DEFAULT_MAX_MESSAGES = 32;
const DEFAULT_HEAD_MESSAGES = 4;
const DEFAULT_TAIL_MESSAGES = 18;
const DEFAULT_TOOL_RETENTION_MESSAGES = 18;

export function selectTaskActiveToolNames(input: {
  readonly availableToolNames: readonly string[];
  readonly stepNumber: number;
  readonly priorToolNames: readonly string[];
  readonly loadedToolNames?: readonly string[];
}): string[] {
  const prior = new Set(input.priorToolNames);
  const loaded = new Set(input.loadedToolNames ?? []);
  // Withholding a tool is DEFERRAL only if something can later hand it over.
  // Where the mechanism is absent the same code is deletion, and a registered
  // tool missing from the lists below is one the model can never call (F-76).
  const deferralIsPossible = input.availableToolNames.some((name) =>
    DEFERRAL_MECHANISM_TOOL_NAMES.has(name)
  );
  return input.availableToolNames.filter((name) => {
    if (DEPRECATED_TOOL_NAMES.has(name)) return false;
    if (
      deferralIsPossible &&
      !INITIAL_READ_TOOL_NAMES.has(name) &&
      !INITIAL_LOCAL_TOOL_NAMES.has(name) &&
      !loaded.has(name)
    ) {
      return false;
    }
    if (REPEAT_HOOK_TOOL_NAMES.has(name) && prior.has(name)) return false;
    return true;
  });
}

export function loadedToolNamesFromSteps(steps: readonly unknown[]): string[] {
  const loaded = new Set<string>();
  for (const step of steps) {
    if (step === null || typeof step !== 'object') continue;
    const record = step as Record<string, unknown>;
    const candidates = [record.toolResults, record.toolCalls].filter(Array.isArray);
    for (const item of candidates.flat()) {
      if (!isToolLoadItem(item)) continue;
      collectLoadedToolNames(item, loaded);
    }
  }
  return [...loaded];
}

function isToolLoadItem(item: unknown): boolean {
  if (item === null || typeof item !== 'object') return false;
  const record = item as Record<string, unknown>;
  const nested =
    record.toolCall !== null && typeof record.toolCall === 'object'
      ? (record.toolCall as Record<string, unknown>).toolName
      : undefined;
  return (record.toolName ?? nested) === 'tool_load';
}

function collectLoadedToolNames(value: unknown, loaded: Set<string>, depth = 0): void {
  if (depth > 5 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectLoadedToolNames(item, loaded, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.name === 'string' && record.name.length > 0) {
    loaded.add(record.name);
  }
  for (const key of ['output', 'result', 'data', 'tools', 'modelVisible', 'descriptors']) {
    collectLoadedToolNames(record[key], loaded, depth + 1);
  }
}

/**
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
