// Private persistence/validation schemas only; never an IPC or renderer wire shape.
import { z } from 'zod';
import { idSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { FOLDER_OUTPUT_LIMITS, folderRelativePathSchema } from './folder-artifact.js';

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
const receipt = outputVersionReferenceSchema
  .extend({
    taskId: idSchema,
    path,
    sizeBytes: nonnegativeSafeIntegerSchema,
    mimeType: z.string().min(1).max(255).nullable(),
    history: outputHistorySchema,
    disposition: z.enum(['registered', 'unchanged']),
  })
  .strict();
export const outputRegistrationReceiptSchema = z.union([
  receipt.extend({ kind: z.literal('file').optional() }).strict(),
  receipt
    .extend({
      kind: z.literal('folder'),
      entry: folderRelativePathSchema,
      sizeBytes: nonnegativeSafeIntegerSchema.max(FOLDER_OUTPUT_LIMITS.totalBytes),
      history: z.object({ kind: z.literal('retained') }).strict(),
    })
    .strict(),
]);
export const outputPublishPolicySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('versioned-publish') }).strict(),
  z.object({ kind: z.literal('create-only') }).strict(),
  z.object({ kind: z.literal('expected-version'), version: outputVersionReferenceSchema }).strict(),
  z.object({ kind: z.literal('expected-hash'), contentHash: contentHashSchema }).strict(),
]);
/** This entire value is admitted as C1 inputJson before any publication I/O. */
const publicationInput = z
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
export const outputPublicationInputSchema = z.union([
  publicationInput.extend({ kind: z.literal('file').optional() }).strict(),
  publicationInput
    .extend({
      kind: z.literal('folder'),
      entry: folderRelativePathSchema,
      sourceSizeBytes: nonnegativeSafeIntegerSchema.max(FOLDER_OUTPUT_LIMITS.totalBytes),
    })
    .strict(),
]);
/** Frozen before exclusive creation; completion is attached once to this attempt. */
export const outputFileStagePlanSchema = z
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
export const outputFilePreparationSchema = z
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
export const outputDirectoryIdentitySchema = z.object({ device: decimal, inode: decimal }).strict();
const folderStage = canonicalPath.refine((value) =>
  /\/folder-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pending$/u.test(value)
);
const folderSnapshot = z
  .string()
  .regex(
    /^snapshots\/folder-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.folder$/u
  );
/** Compact immutable evidence only: the manifest never enters a C1/preparation row. */
export const outputFolderStagePlanSchema = z
  .object({
    type: z.literal('output-folder-stage-plan-v1'),
    producerAgentId: idSchema,
    productRunId: idSchema,
    canonicalPath,
    parent: outputDirectoryIdentitySchema,
    stagePath: folderStage,
    predecessor: z.null(),
    priorVersion: outputVersionReferenceSchema.nullable(),
    contentHash: contentHashSchema,
    sizeBytes: nonnegativeSafeIntegerSchema.max(FOLDER_OUTPUT_LIMITS.totalBytes),
    mimeType: z.string().min(1).max(255).nullable(),
    entry: folderRelativePathSchema,
    snapshotPath: folderSnapshot,
    mode: z.never().optional(),
  })
  .strict();
export const outputFolderPreparationSchema = outputFolderStagePlanSchema
  .omit({ mode: true })
  .extend({
    type: z.literal('output-folder-preparation-v1'),
    stageIdentity: outputDirectoryIdentitySchema,
    history: z.object({ kind: z.literal('retained') }).strict(),
  })
  .strict();
export const outputStagePlanSchema = z.union([
  outputFileStagePlanSchema,
  outputFolderStagePlanSchema,
]);
export const outputPreparationSchema = z.union([
  outputFilePreparationSchema,
  outputFolderPreparationSchema,
]);
export type OutputStagePlan = z.infer<typeof outputStagePlanSchema>;
export type OutputFilePreparation = z.infer<typeof outputFilePreparationSchema>;
export type OutputFolderStagePlan = z.infer<typeof outputFolderStagePlanSchema>;
export type OutputFolderPreparation = z.infer<typeof outputFolderPreparationSchema>;
export type OutputDirectoryIdentity = z.infer<typeof outputDirectoryIdentitySchema>;
export type OutputFileIdentity = z.infer<typeof outputFileIdentitySchema>;
export type RegisteredOutputVersion = z.infer<typeof outputVersionReferenceSchema>;
export type OutputRegistrationReceipt = z.infer<typeof outputRegistrationReceiptSchema>;
export type OutputPublicationInput = z.infer<typeof outputPublicationInputSchema>;
export type OutputPreparation = z.infer<typeof outputPreparationSchema>;

export type OutputHistory = z.infer<typeof outputHistorySchema>;
