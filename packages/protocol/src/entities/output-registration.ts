// Private persistence/validation schemas only; never an IPC or renderer wire shape.
import { z } from 'zod';
import { idSchema, nonnegativeSafeIntegerSchema } from './common.js';

const path = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => value.startsWith('/') && !value.includes('\0'));
const contentHashSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const canonicalPath = path.refine(
  (value) => !value.split('/').some((part) => part === '.' || part === '..')
);
const positive = nonnegativeSafeIntegerSchema.refine((value) => value > 0);
const decimal = z
  .string()
  .regex(/^-?[0-9]+$/u)
  .max(32);
export const outputFileIdentitySchema = z
  .object({
    device: decimal,
    inode: decimal,
    sizeBytes: nonnegativeSafeIntegerSchema,
    modifiedNs: decimal,
    changedNs: decimal,
  })
  .strict();
export const outputVersionReferenceSchema = z
  .object({
    artifactId: idSchema,
    version: positive,
    contentHash: contentHashSchema,
  })
  .strict();
export const outputHistorySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('retained') }).strict(),
  z
    .object({
      kind: z.literal('unavailable'),
      reason: z.enum(['snapshot-size-limit', 'legacy-bytes-unavailable']),
    })
    .strict(),
]);
export const outputRegistrationReceiptSchema = outputVersionReferenceSchema
  .extend({
    taskId: idSchema,
    path,
    sizeBytes: nonnegativeSafeIntegerSchema,
    mimeType: z.string().min(1).max(255).nullable(),
    history: outputHistorySchema,
    disposition: z.enum(['registered', 'unchanged']),
  })
  .strict();
export const outputPublishPolicySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('versioned-publish') }).strict(),
  z.object({ kind: z.literal('create-only') }).strict(),
  z.object({ kind: z.literal('expected-version'), version: outputVersionReferenceSchema }).strict(),
  z.object({ kind: z.literal('expected-hash'), contentHash: contentHashSchema }).strict(),
]);
/** This entire value is admitted as C1 inputJson before any publication I/O. */
export const outputPublicationInputSchema = z
  .object({
    type: z.literal('output-publication-v1'),
    completionId: idSchema,
    targetPath: path,
    sourceContentHash: contentHashSchema,
    sourceSizeBytes: nonnegativeSafeIntegerSchema,
    mimeType: z.string().min(1).max(255).nullable(),
    policy: outputPublishPolicySchema,
  })
  .strict();
/** Frozen before exclusive creation; completion is attached once to this attempt. */
export const outputStagePlanSchema = z
  .object({
    type: z.literal('output-stage-plan-v1'),
    producerAgentId: idSchema,
    productRunId: idSchema,
    canonicalPath,
    parent: z.object({ device: decimal, inode: decimal }).strict(),
    stagePath: canonicalPath.refine((value) =>
      /\/output-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pending$/u.test(value)
    ),
    predecessor: outputFileIdentitySchema.nullable(),
    priorVersion: outputVersionReferenceSchema.nullable(),
    contentHash: contentHashSchema,
    sizeBytes: nonnegativeSafeIntegerSchema,
    mimeType: z.string().min(1).max(255).nullable(),
    mode: z.number().int().min(0).max(0o777),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.stagePath.slice(0, value.stagePath.lastIndexOf('/')) !==
      value.canonicalPath.slice(0, value.canonicalPath.lastIndexOf('/'))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Stage must share the target directory',
      });
    }
  });
export type OutputStagePlan = z.infer<typeof outputStagePlanSchema>;

export const outputPreparationSchema = z
  .object({
    type: z.literal('output-preparation-v1'),
    producerAgentId: idSchema,
    productRunId: idSchema,
    canonicalPath,
    parent: z.object({ device: decimal, inode: decimal }).strict(),
    stagePath: canonicalPath,
    stageIdentity: outputFileIdentitySchema,
    predecessor: outputFileIdentitySchema.nullable(),
    priorVersion: outputVersionReferenceSchema.nullable(),
    contentHash: contentHashSchema,
    sizeBytes: nonnegativeSafeIntegerSchema,
    mimeType: z.string().min(1).max(255).nullable(),
    /** Profile-private relative locator, never a path supplied by the model. */
    snapshotPath: z
      .string()
      .regex(/^snapshots\/[0-9a-f]{64}\.bytes$/u)
      .nullable(),
    history: outputHistorySchema,
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.history.kind === 'retained') !== (value.snapshotPath !== null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'History locator must match availability',
      });
    }
    if (
      value.snapshotPath !== null &&
      value.snapshotPath !== `snapshots/${value.contentHash}.bytes`
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'History locator must match publication hash',
      });
    }
    if (value.stageIdentity.sizeBytes !== value.sizeBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Stage size must match publication',
      });
    }
  });
export type OutputFileIdentity = z.infer<typeof outputFileIdentitySchema>;
export type RegisteredOutputVersion = z.infer<typeof outputVersionReferenceSchema>;
export type OutputRegistrationReceipt = z.infer<typeof outputRegistrationReceiptSchema>;
export type OutputPublicationInput = z.infer<typeof outputPublicationInputSchema>;
export type OutputPreparation = z.infer<typeof outputPreparationSchema>;

export type OutputHistory = z.infer<typeof outputHistorySchema>;
