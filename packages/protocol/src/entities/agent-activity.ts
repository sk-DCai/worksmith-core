import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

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
} as const;

/** Which durable record produced the entry. */
export const agentActivityKindSchema = z.enum(['footprint', 'approval', 'message', 'run']);
export type AgentActivityKind = z.infer<typeof agentActivityKindSchema>;

/**
 * How the entry ended, when the source knows. `held` is an approval still
 * waiting — the row the Log renders with inline Approve/Deny — and `null` means
 * the source records no outcome (a footprint is a fact, not an attempt).
 */
export const agentActivityStatusSchema = z.enum([
  'ok',
  'held',
  'denied',
  'expired',
  'running',
  'failed',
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
    detail: z.string().max(AGENT_ACTIVITY_LIMITS.detailCharacters).nullable(),
    status: agentActivityStatusSchema.nullable(),
    /** Advisory drill-in handles; nullable because not every source has both. */
    taskId: idSchema.nullable(),
    runId: idSchema.nullable(),
    occurredAt: isoTimestampSchema,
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
