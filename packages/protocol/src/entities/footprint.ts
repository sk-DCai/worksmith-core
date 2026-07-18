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
