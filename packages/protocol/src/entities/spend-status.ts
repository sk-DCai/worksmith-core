import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from './common.js';
import { spendCeilingSchema } from './workspace-settings.js';
import { workspaceSuspensionReasonSchema } from './workspace-suspensions.js';

/**
 * The durable liability ledger's wire vocabulary (implementation plan §3.2-1 as
 * amended by the second review P0-R1, §7 W0b item 6).
 *
 * WHY A LEDGER AND NOT A ROLLUP. Checking an accumulated total at two
 * checkpoints is not a ceiling: concurrent dispatches all read "below cap" and
 * all proceed, and a null-cost attempt creates liability the total never sees.
 * The control is therefore a durable ledger with an atomic compare-and-reserve
 * before the credential lease, and the WINDOW is measured over states — not over
 * whatever the usage rows happened to record afterwards.
 */

/**
 * A liability's lifecycle.
 *
 *  - `reserved`  — money we have committed to possibly spend. Counts.
 *  - `committed` — the dispatch happened and the real cost is known. Counts.
 *  - `released`  — the dispatch never reached the provider. Stops counting; this
 *                  is the ONLY state that gives the window its money back.
 *  - `unknown`   — the `unknown_after_interrupt` case: we cannot say whether the
 *                  provider billed us. Counts at the reserved amount, forever,
 *                  because "we do not know" must cost the same as "we spent it"
 *                  or the ceiling is defeated by killing the process.
 */
export const SPEND_LIABILITY_STATES = ['reserved', 'committed', 'released', 'unknown'] as const;
export const spendLiabilityStateSchema = z.enum(SPEND_LIABILITY_STATES);
export type SpendLiabilityState = z.infer<typeof spendLiabilityStateSchema>;

/** The states that count against the rolling window. Everything else is `released`. */
export const COUNTED_SPEND_LIABILITY_STATES = ['reserved', 'committed', 'unknown'] as const;

/**
 * WHERE the reserved figure came from — price provenance, stored with the
 * liability rather than recomputed later.
 *
 *  - `catalog`         — the price catalog had a rate for this model; the
 *                        reservation is its worst case (max output × list price).
 *  - `source_override` — no catalog rate, but the source carries an explicit
 *                        user-set `maxMicrocentsPerDispatch`. The override IS
 *                        the reservation (§10.2: it "doubles as the reservation").
 *  - `local_zero`      — a local source kind, declared zero-cost. Nothing is
 *                        billed, so nothing is reserved.
 *
 * There is deliberately no `estimated` or `unpriced` member: a metered model
 * with no price and no override is REFUSED, never reserved at a guess.
 */
export const SPEND_PRICE_SOURCES = ['catalog', 'source_override', 'local_zero'] as const;
export const spendPriceSourceSchema = z.enum(SPEND_PRICE_SOURCES);
export type SpendPriceSource = z.infer<typeof spendPriceSourceSchema>;

/**
 * The source kinds whose cost policy W0b can state.
 *
 * Left deliberately SMALL. W4 lands the real source model, and every kind it
 * adds has to declare its own cost policy here — a kind absent from this union
 * is a compile error at the resolver rather than a silent zero-cost reservation,
 * which is the fail-closed half of §10.2's missing-price rule.
 */
export const SPEND_SOURCE_KINDS = ['metered', 'local_process', 'local_runtime'] as const;
export const spendSourceKindSchema = z.enum(SPEND_SOURCE_KINDS);
export type SpendSourceKind = z.infer<typeof spendSourceKindSchema>;

/** The local kinds, declared zero-cost by kind (§10.2). */
export const ZERO_COST_SPEND_SOURCE_KINDS: readonly SpendSourceKind[] = Object.freeze([
  'local_process',
  'local_runtime',
]);

/**
 * Where the rolling window stands against its ceiling.
 *
 *  - `ok`   — below the soft threshold, or no ceiling is configured.
 *  - `soft` — at or past the soft threshold: warn, and refuse `event`-started
 *             work before the person sitting at the machine.
 *  - `hard` — at or past the hard threshold: refuse everything and trip the
 *             `spend_cap` suspension.
 */
export const spendCeilingLevelSchema = z.enum(['ok', 'soft', 'hard']);
export type SpendCeilingLevel = z.infer<typeof spendCeilingLevelSchema>;

/**
 * The read model behind `workspace.getSpendStatus` — one answer to "may this
 * workspace spend, and how close is it?", so no surface derives its own.
 *
 * The three counted sub-totals are carried separately because they answer
 * different questions: `reserved` is money in flight, `committed` is money spent,
 * and `unknown` is money we cannot account for. A single blended figure hides
 * exactly the case a user needs to see.
 */
export const spendStatusSchema = z
  .object({
    /** `null` when the user has configured no ceiling — the shipped default. */
    ceiling: spendCeilingSchema.nullable(),
    windowHours: z.number().int().positive(),
    /** Sum of `reserved + committed + unknown` inside the window. */
    windowMicrocents: nonnegativeSafeIntegerSchema,
    reservedMicrocents: nonnegativeSafeIntegerSchema,
    committedMicrocents: nonnegativeSafeIntegerSchema,
    unknownMicrocents: nonnegativeSafeIntegerSchema,
    level: spendCeilingLevelSchema,
    suspended: z.boolean(),
    suspensionReasons: z
      .array(workspaceSuspensionReasonSchema)
      .max(2)
      .refine((reasons) => new Set(reasons).size === reasons.length, {
        message: 'Suspension reasons are a set',
      }),
  })
  .strict();
export type SpendStatus = z.infer<typeof spendStatusSchema>;

/**
 * The window a status read is taken over when the caller does not name one and
 * no ceiling is configured. One day, matching the ceiling shape's own units.
 */
export const DEFAULT_SPEND_WINDOW_HOURS = 24;

/** Why a reservation could not be resolved. Refusal is fail-CLOSED, by design. */
export const reservationRefusalSchema = z.enum(['unpriced_model']);
export type ReservationRefusal = z.infer<typeof reservationRefusalSchema>;
