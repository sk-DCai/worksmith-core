import { z } from 'zod';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

export const footprintScopeSchema = z.enum(['file', 'app']);
export type FootprintScope = z.infer<typeof footprintScopeSchema>;

export const fileFootprintClassificationSchema = z.enum(['created', 'edited', 'read', 'deleted']);
export type FileFootprintClassification = z.infer<typeof fileFootprintClassificationSchema>;

export const appFootprintClassificationSchema = z.enum([
  'created',
  'edited',
  'read',
  'drafted',
  'sent',
  'deleted',
]);
export type AppFootprintClassification = z.infer<typeof appFootprintClassificationSchema>;

export const footprintClassificationSchema = z.union([
  fileFootprintClassificationSchema,
  appFootprintClassificationSchema,
]);
export type FootprintClassification = z.infer<typeof footprintClassificationSchema>;

export const footprintDiffstatSchema = z.object({
  adds: nonnegativeSafeIntegerSchema,
  dels: nonnegativeSafeIntegerSchema,
});
export type FootprintDiffstat = z.infer<typeof footprintDiffstatSchema>;

const footprintFields = {
  id: idSchema,
  taskId: idSchema,
  runId: idSchema,
  agentId: idSchema,
  target: z.string().min(1),
  /**
   * The whole of a FILE footprint's `target` as a person may see it, when that
   * differs: a home folder's path from the home folder down
   * (`~/Documents/leads.csv`, never `/Users/priya/…`). Absent when `target`
   * already names no one's home. The run summary sets it; the outputs card
   * paints it, never the raw path (FOOTPRINT-HOVER-3).
   */
  targetDisplay: z.string().min(1).optional(),
  /**
   * The footprint's NAME beside `targetDisplay`: the last segment of the real
   * path, or `~` exactly when the target IS a home folder, decided on the real
   * path (FOOTPRINT-HOVER-2 v1.2). Where the display form is only `~`, this says
   * whether that is a home folder or a file inside a folder called `home`.
   */
  labelDisplay: z.string().min(1).optional(),
  approvalsAsked: nonnegativeSafeIntegerSchema.default(0),
  approvalsGranted: nonnegativeSafeIntegerSchema.default(0),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
};

const fileFootprintSchema = z.object({
  ...footprintFields,
  scope: z.literal('file'),
  connectionId: z.null(),
  classification: fileFootprintClassificationSchema,
  diffstat: footprintDiffstatSchema.nullable().default(null),
});

const appFootprintSchema = z.object({
  ...footprintFields,
  scope: z.literal('app'),
  connectionId: idSchema,
  /**
   * What the user calls the account this act reached (F8). Additive and
   * optional: a producer that omits it states only "some connection", which is
   * all a pre-selection row could ever say.
   *
   * It exists because `connectionId` is an internal id and a workspace can hold
   * two accounts of one app — a ledger line reading "Gmail" cannot say which
   * mailbox was written to, and that is precisely what a receipt is for. The
   * value is `connections.account_label`, derived from the toolkit and a count
   * and never from vendor data.
   */
  accountLabel: z.string().min(1).optional(),
  classification: appFootprintClassificationSchema,
  diffstat: z.null().default(null),
});

export const footprintSchema = z
  .discriminatedUnion('scope', [fileFootprintSchema, appFootprintSchema])
  .superRefine(({ approvalsAsked, approvalsGranted, classification, diffstat, scope }, context) => {
    if (approvalsGranted > approvalsAsked) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Granted approvals cannot exceed asked approvals',
        path: ['approvalsGranted'],
      });
    }
    if (
      scope === 'file' &&
      classification !== 'created' &&
      classification !== 'edited' &&
      diffstat
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Diffstats apply only to created or edited files',
        path: ['diffstat'],
      });
    }
  });
export type Footprint = z.infer<typeof footprintSchema>;

/**
 * A cold transcript asks only for run ids that are already visible in its
 * bounded read model. A bounded number of references per id keeps the utility
 * response bounded independently of the size of the task-global ledger.
 */
export const TRANSCRIPT_ARTIFACT_REFERENCE_LIMIT = 64;

/**
 * L5-4: how many files one run can name in the transcript. The message shows
 * the first six as cards and the rest behind "and N more files".
 */
export const TRANSCRIPT_ARTIFACT_FILES_PER_RUN = 24;

/** The whole response's bound, across every requested run. */
export const TRANSCRIPT_ARTIFACT_REFERENCE_MAX = 256;

/**
 * One file (or C4 folder) a run produced. `artifact` is present when the output
 * is a registered C2 version — the newest version of that artifact this run
 * made — and absent for a legacy output only the footprint ledger knows about.
 */
export const transcriptArtifactReferenceSchema = z
  .object({
    runtimeRunId: idSchema,
    footprint: footprintSchema,
    artifact: z
      .object({
        artifactId: idSchema,
        version: z.number().int().positive(),
        kind: z.enum(['file', 'folder']),
      })
      .strict()
      .optional(),
  })
  .strict();
export type TranscriptArtifactReference = z.infer<typeof transcriptArtifactReferenceSchema>;

/**
 * One memory line on a run receipt (INTENT §"Memory extraction is a consequence,
 * so it appears on the task receipt", amendment 2: "Scope is visible on that
 * receipt line"). A read-model projection of a durable memory item — never a
 * handle the receipt can write through.
 */
export const memoryReceiptScopeSchema = z.enum([
  'user',
  'agent',
  'project',
  'conversation',
  'task',
]);
export type MemoryReceiptScope = z.infer<typeof memoryReceiptScopeSchema>;

/** One line of receipt copy; the ledger holds the full item. */
export const MEMORY_RECEIPT_TEXT_MAX = 200;

export const memoryReceiptEntrySchema = z
  .object({
    id: idSchema,
    scope: memoryReceiptScopeSchema,
    text: z.string().min(1).max(MEMORY_RECEIPT_TEXT_MAX),
    /**
     * True when this run RE-CONFIRMED a fact the agent already held rather than
     * learning a new one — curation classifies a near-identical restatement as
     * `reinforce`, which writes no new row (W4 §D2).
     *
     * Optional and additive: a producer that omits it is stating "learned", and
     * every reader defaults it. Without the distinction, re-teaching a fact
     * produced NO receipt line at all and the app looked like it had ignored
     * the user (live E2E 2026-08-01).
     */
    reaffirmed: z.boolean().optional(),
  })
  .strict();
export type MemoryReceiptEntry = z.infer<typeof memoryReceiptEntrySchema>;
