import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';
import { grantModeSchema } from './ruleset.js';
import { usageFragmentsSchema } from './run-usage-observation.js';

/**
 * The Log chip's read model (D-A8, narrowed): "every tool call, file touch, and
 * message, in order".
 *
 * It is a MERGE, not a new table. Four durable sources already record what an
 * agent did — `footprints` (what it touched), `approval_requests` (what it had
 * to ask about), `message_timeline` (what it said) and `runs` (what it started)
 * — and three of them carry a per-agent index added with per-agent activity
 * views as the stated rationale. Writing a fifth table would duplicate those
 * rows and let the copy drift from the record the gate actually enforces.
 *
 * Every entry is therefore a PROJECTION with a stable, source-qualified id, so
 * the same underlying row always yields the same entry id and a re-read cannot
 * produce a duplicate-looking log.
 */

export const AGENT_ACTIVITY_LIMITS = {
  /** One page of the Log chip. */
  entries: 200,
  defaultLimit: 100,
  verbCharacters: 64,
  targetCharacters: 512,
  detailCharacters: 512,
  skillFragments: 16,
} as const;

/**
 * Which durable record produced the entry.
 *
 * `tool` is §3.2-7's user-facing half: a tool call the runtime dispatched and
 * never saw the end of. It is NOT a footprint — a footprint is a fact about
 * something that provably happened, and the whole point of this row is that
 * nobody knows whether it did. It is projected from `runtime_effect_ledger`,
 * the same durable call-start record the crash-repair classifier reads, so the
 * Log can never claim an uncertainty the ledger does not hold.
 */
export const agentActivityKindSchema = z.enum([
  'footprint',
  'approval',
  'message',
  'run',
  'tool',
  // W5's dual-eval shadow mode: a call where the two permission evaluators
  // disagreed. It belongs on the Log rather than on a screen of its own for the
  // reason every other kind here does — "what did this agent do, and what did
  // the permission system say about it" is one story, and a disagreement about
  // a call the user can see in the same list is reviewable in a way a separate
  // counter never is. The row reports what was ENFORCED first; the second
  // verdict was never acted on.
  'permission',
  // L5d: the thread's context was compacted. Projected from `transcript_summaries`
  // — the one durable record a compaction leaves — so the Log cannot report a
  // compaction that did not happen, or stay silent about one that did.
  //
  // It is ON the Log because a compaction is something that HAPPENED TO the
  // conversation the user is reading. A thread whose earlier turns quietly stop
  // being visible to the model, with nothing anywhere saying so, is the shape
  // that makes a coherent agent look like a forgetful one.
  'compaction',
]);
export type AgentActivityKind = z.infer<typeof agentActivityKindSchema>;

/**
 * How the entry ended, when the source knows. `held` is an approval still
 * waiting — the row the Log renders with inline Approve/Deny — and `null` means
 * the source records no outcome (a footprint is a fact, not an attempt).
 *
 * `interrupted` and `cancelled` were added for D-61. Before them a run had only
 * `running` and `ok` to be said with, because `runs` records no status of its
 * own — so a SIGKILLed run (`runtime_runs.status = outcome_unknown`, task
 * `failed`) and a provider-interrupted one both reported "ok", the same word a
 * genuinely completed run gets, on the one surface whose whole claim is that it
 * reports what actually happened. The three settled outcomes a run can really
 * have are distinct facts and the schema now lets the reader say which:
 *
 *   - `ok`          — it finished (runtime `completed`).
 *   - `failed`      — it reported trouble and stopped (runtime `failed`).
 *   - `interrupted` — its result was never observed (runtime `outcome_unknown`);
 *                     the exact state the transcript calls "Interrupted — result
 *                     unknown".
 *   - `cancelled`   — it was stopped on purpose (runtime `cancelled`).
 */
export const agentActivityStatusSchema = z.enum([
  'ok',
  'held',
  'denied',
  'expired',
  'running',
  'failed',
  'interrupted',
  'cancelled',
]);
export type AgentActivityStatus = z.infer<typeof agentActivityStatusSchema>;

export const agentActivityEntrySchema = z
  .object({
    /** `<kind>:<source row id>` — stable across re-reads. */
    id: idSchema,
    kind: agentActivityKindSchema,
    /** What happened, in the log's own vocabulary: read, edited, asked, said. */
    verb: z.string().min(1).max(AGENT_ACTIVITY_LIMITS.verbCharacters),
    /** What it happened to: a path, a tool name, a conversation. */
    target: z.string().min(1).max(AGENT_ACTIVITY_LIMITS.targetCharacters),
    /**
     * The whole of `target` as a person may see it, when that differs from
     * `target`: a home folder's path from the home folder down
     * (`~/Documents/leads.csv`, never `/Users/priya/…`). Absent when `target`
     * already is its own display form. The Log's hover reads this, never the
     * raw path (FOOTPRINT-HOVER-1).
     */
    targetDisplay: z.string().min(1).max(AGENT_ACTIVITY_LIMITS.targetCharacters).optional(),
    /**
     * A footprint's LABEL, when it has a `targetDisplay`: the last segment of the
     * real path, or `~` exactly when the target IS a home folder, decided by the
     * read model on the real path. The Log, the drill-in and the chat print it;
     * the renderer never guesses it from the display form (FOOTPRINT-HOVER-2 v1.2).
     */
    labelDisplay: z.string().min(1).max(AGENT_ACTIVITY_LIMITS.targetCharacters).optional(),
    detail: z.string().max(AGENT_ACTIVITY_LIMITS.detailCharacters).nullable(),
    status: agentActivityStatusSchema.nullable(),
    /**
     * Why it ended badly, in the words the product already uses for it, or
     * `null` when the source recorded none. Only a settled-badly row can carry
     * one; `detail` stays what the row IS, this is what went wrong with it.
     */
    reason: z.string().max(AGENT_ACTIVITY_LIMITS.detailCharacters).nullable(),
    /** Advisory drill-in handles; nullable because not every source has both. */
    taskId: idSchema.nullable(),
    runId: idSchema.nullable(),
    routineId: idSchema.nullable().optional(),
    occurredAt: isoTimestampSchema,
    /** Approval decision scope; null when no mode was recorded, omitted for other sources. */
    grantMode: grantModeSchema.nullable().optional(),
    /** Approval settlement time; null while waiting, omitted for other sources. */
    resolvedAt: isoTimestampSchema.nullable().optional(),
    /** Execution-time evidence, absent for legacy receipts. Raw tool payloads never cross here. */
    execution: z
      .object({
        toolCallId: idSchema,
        redactedArgs: z.record(z.string(), z.unknown()),
        resultSummary: z.string().max(512).nullable(),
        permissionKey: z.string().max(128),
        authorityKind: z.enum(['once', 'always', 'chat', 'task', 'rule']),
        authorityId: z.string().max(256),
        authoritySummary: z.string().max(512),
      })
      .strict()
      .optional(),
    /** Persisted model-usage skill records, bounded for the Log; absent on older rows. */
    skillFragments: usageFragmentsSchema.max(AGENT_ACTIVITY_LIMITS.skillFragments).optional(),
    /** Skill items not shown by the bounded list, including cut aggregate counts. */
    skillFragmentsOmittedCount: z.number().int().nonnegative().safe().optional(),
  })
  .strict();
export type AgentActivityEntry = z.infer<typeof agentActivityEntrySchema>;

export const agentActivityPageSchema = z
  .object({
    agentId: idSchema,
    entries: z.array(agentActivityEntrySchema).max(AGENT_ACTIVITY_LIMITS.entries),
  })
  .strict();
export type AgentActivityPage = z.infer<typeof agentActivityPageSchema>;
