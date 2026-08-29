import { z } from 'zod';

/**
 * Which slot a durable run occupies while it executes (L5b, "conversational
 * while detached").
 *
 * `interactive` is the ATTENDED lane: a person is waiting on this answer right
 * now. An agent holds exactly one at a time, so a conversation can never answer
 * itself out of order.
 *
 * `background` is DETACHED work: a schedule, a trigger, an agent-to-agent
 * delivery — or a run the person has already moved on from. Detaching is what
 * keeps the agent conversational: the older run keeps its own lease and keeps
 * working, it just stops holding the attended slot, so the next chat message is
 * admitted immediately instead of queueing behind twenty minutes of tool calls.
 *
 * The lane is a property of the RUN, not of the task: whether a run leaves a
 * task behind is decided by promotion at settle (L0 §4), long after admission.
 */
export const runAdmissionLaneValues = ['interactive', 'background'] as const;

export const runAdmissionLaneSchema = z.enum(runAdmissionLaneValues);

export type RunAdmissionLane = z.infer<typeof runAdmissionLaneSchema>;

/**
 * How many runs may execute AT ONCE, per admission scope (one agent) and in
 * total across the app.
 *
 * - `interactivePerScope: 1` — one attended reply per agent. A second chat
 *   message detaches the first run rather than queueing behind it, so the
 *   ordering a conversation depends on is preserved without ever blocking it.
 * - `backgroundPerScope: 3` — an agent may have three detached runs in flight.
 *   Enough for a long task plus the runs that detached behind it; low enough
 *   that one agent cannot monopolise the worker or a provider's rate limit.
 * - `totalInFlight: 8` — the app-wide ceiling. Bounds concurrent provider
 *   streams, SQLite write contention, and the heartbeat timers each run owns.
 *
 * These are ceilings on CONCURRENCY, never on queue depth: anything over the
 * bound waits for a slot and is claimed the moment one frees.
 */
export const RUN_ADMISSION_BOUNDS = {
  interactivePerScope: 1,
  backgroundPerScope: 3,
  totalInFlight: 8,
} as const;

export const runAdmissionBoundsSchema = z
  .object({
    interactivePerScope: z.number().int().positive().max(64),
    backgroundPerScope: z.number().int().nonnegative().max(64),
    totalInFlight: z.number().int().positive().max(256),
  })
  .strict()
  .readonly();

export type RunAdmissionBounds = z.infer<typeof runAdmissionBoundsSchema>;

/** The default bounds as a parsed value, for callers that take an override. */
export const defaultRunAdmissionBounds = (): RunAdmissionBounds =>
  runAdmissionBoundsSchema.parse(RUN_ADMISSION_BOUNDS);
