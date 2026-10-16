import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { boundedTextSchema, runtimeIdSchema } from '../runtime/limits.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { isoTimestampSchema } from './common.js';

/**
 * One durable conversation turn of a task: the prompt the user sent, the run it
 * started, the model selection it was sent with, and the terminal status that
 * run reached.
 *
 * This is the DURABLE mirror of the renderer's per-task turn cache. The cache
 * lives in sessionStorage, which a crash or a relaunch clears — after which the
 * task view could only rebuild the transcript from the single `runId` in the
 * URL, so every earlier turn of a multi-turn conversation vanished (live E2E
 * 2026-07-31). These rows are the read-back that survives the process.
 *
 * `ordinal` is assigned at append time and is the ONLY ordering key: turns
 * render chronologically regardless of which run the URL carries, and two
 * appends inside the same millisecond stay ordered.
 */

/** Per-turn bounds. Prompts mirror the renderer cache; snapshots stay small. */
export const TASK_TURN_LIMITS = {
  promptBytes: 8 * 1_024,
  assistantBytes: 32 * 1_024,
  /** Turns read back for one task — the newest window, oldest dropped. */
  turnsPerTask: 24,
  /**
   * Total assistant-snapshot bytes one read-back may carry. Snapshots are a
   * cache (the run ledger remains authoritative), so the newest ones are kept
   * and older ones are dropped rather than letting a long conversation exceed
   * the response cap.
   */
  assistantBudgetBytes: 256 * 1_024,
} as const;

/**
 * The run status a turn settled at, in the task view's own vocabulary. Kept as
 * an explicit enum rather than reusing the runtime `RunStatus`: this is the
 * projected state the transcript renders, including view-only states like
 * `reconnecting` that no durable run ever holds.
 */
export const taskTurnStatusSchema = z.enum([
  'queued',
  'streaming',
  'running',
  'waiting_for_approval',
  'waiting_for_credit',
  'reconciling',
  'outcome_unknown',
  'stopping',
  'done',
  'stopped',
  'failed',
  'reconnecting',
  'error',
]);
export type TaskTurnStatus = z.infer<typeof taskTurnStatusSchema>;

/**
 * The model the turn was sent with — the same closed vocabularies a run start
 * carries, so a durable turn round-trips into the composer's selection without
 * a cast and a selection that could never have run can never be persisted.
 */
export const taskTurnSelectionSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    model: runtimeModelIdSchema,
    effort: effortIdSchema,
    speed: z.enum(['standard', 'fast']),
  })
  .strict();
export type TaskTurnSelection = z.infer<typeof taskTurnSelectionSchema>;

/**
 * The assistant stream snapshot, carried as serialized JSON rather than a
 * modelled object: it is an opaque view-layer cache entry (an AI SDK
 * `UIMessage`) that the renderer already round-trips through JSON, and the
 * boundary's job here is to bound it, not to re-specify it. Absent when no
 * snapshot was cached or when the read-back dropped it to stay within budget.
 */
export const taskTurnAssistantSchema = boundedTextSchema(TASK_TURN_LIMITS.assistantBytes);

/** One assistant message of a turn, as the snapshot carries it. */
export interface AssistantSnapshotMessage {
  /**
   * Empty when the row carries no id of its own — the shape W0 wrote, and the
   * shape F-61 left in production for as long as no `messageId` reached the
   * `start` chunk. A reader that only wants the WORDS may ignore this; a reader
   * that keys a durable row on it must skip the message instead of inventing one.
   */
  readonly id: string;
  /** AI SDK `UIMessage` parts, still opaque at this boundary. */
  readonly parts: readonly unknown[];
}

/**
 * How a turn's several messages read as one body of text.
 *
 * A blank line, because these are separate messages rather than one paragraph:
 * concatenating them (the rule when joining PARTS of a single message) would run
 * the last sentence of one message into the first word of the next, for the
 * reader and for the model that receives the turn as context.
 */
export const ASSISTANT_SNAPSHOT_TEXT_SEPARATOR = '\n\n';

/**
 * The assistant messages a `assistantJson` snapshot holds, in turn order.
 *
 * TWO SHAPES, ONE READER (D-63). A turn is now several messages, so the field
 * carries an ARRAY of them. Every row written before D-63 carries a single
 * `UIMessage` OBJECT, and those rows are durable data nobody re-writes — so a
 * bare object reads back as the one-message turn it always was. Spelled once,
 * here, because five readers across three packages (the settlement writer, the
 * model-history loader, the renderer's read-back, the room preview and the
 * legacy backfill) have to agree about it or the same row means different things
 * on different surfaces.
 *
 * Defensive by contract: the snapshot is opaque JSON, so anything unreadable
 * yields no messages rather than throwing at a caller whose real job is
 * elsewhere.
 */
export function assistantSnapshotMessages(
  assistantJson: string
): readonly AssistantSnapshotMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(assistantJson);
  } catch {
    return [];
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  return candidates.flatMap((candidate) => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
    const record = candidate as { readonly id?: unknown; readonly parts?: unknown };
    if (!Array.isArray(record.parts)) return [];
    return [
      {
        id: typeof record.id === 'string' ? record.id : '',
        parts: record.parts as readonly unknown[],
      },
    ];
  });
}

/** The visible words of one snapshot message, in part order. */
export function assistantSnapshotMessageText(message: AssistantSnapshotMessage): string {
  return message.parts
    .flatMap((part) => {
      if (part === null || typeof part !== 'object') return [];
      const record = part as { readonly type?: unknown; readonly text?: unknown };
      return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join('')
    .trim();
}

/**
 * The whole turn's visible words: every message that said something, in order,
 * separated by {@link ASSISTANT_SNAPSHOT_TEXT_SEPARATOR}.
 *
 * Only `text` parts are carried, as every reader of this field already did:
 * reasoning and tool parts belong to the run ledger, and a tool part without its
 * durable call/result pairing is a malformed message rather than a richer one.
 */
export function assistantSnapshotText(assistantJson: string): string {
  return assistantSnapshotMessages(assistantJson)
    .map(assistantSnapshotMessageText)
    .filter((text) => text.length > 0)
    .join(ASSISTANT_SNAPSHOT_TEXT_SEPARATOR);
}

export const taskTurnSchema = z
  .object({
    runId: runtimeIdSchema,
    /** Derived from runtime lineage on reads; absent on older payloads. */
    retryOfRunId: runtimeIdSchema.nullable().optional(),
    prompt: boundedTextSchema(TASK_TURN_LIMITS.promptBytes),
    projectId: runtimeIdSchema.nullable(),
    selection: taskTurnSelectionSchema,
    status: taskTurnStatusSchema,
    /** Canonical transcript message this user turn answers, when one was accepted. */
    replyToId: runtimeIdSchema.optional(),
    assistantJson: taskTurnAssistantSchema.optional(),
    createdAt: isoTimestampSchema,
  })
  .strict();
export type TaskTurn = z.infer<typeof taskTurnSchema>;

/**
 * The append request: one turn addressed to the task that owns it.
 *
 * `replyToId` names the message the turn's prompt ANSWERS — the finalised
 * design's quote-reply (UI audit 2026-09-08). It sits on the REQUEST rather
 * than requiring the turn because it is a hint for the transcript row this
 * append also writes. `task_turns` has no column for it; read-back projects the
 * validated canonical link from that transcript row onto `TaskTurn`.
 *
 * A HINT the writer validates rather than trusts. `TaskTurnStore` keeps it only
 * when it resolves to a message in the very conversation the row lands in, and
 * otherwise drops it and appends the message anyway — a quote that cannot be
 * drawn is never a reason to lose what somebody typed.
 */
export const appendTaskTurnRequestSchema = z
  .object({ taskId: runtimeIdSchema, turn: taskTurnSchema, replyToId: runtimeIdSchema.optional() })
  .strict();
export type AppendTaskTurnRequest = z.infer<typeof appendTaskTurnRequestSchema>;
