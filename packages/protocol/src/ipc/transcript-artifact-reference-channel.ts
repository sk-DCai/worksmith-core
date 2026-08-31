import { z } from 'zod';
import {
  TRANSCRIPT_ARTIFACT_REFERENCE_LIMIT,
  transcriptArtifactReferenceSchema,
} from '../entities/index.js';
import { RUNTIME_LIMITS, runtimeIdSchema, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);

/** One task-owned produced-file reference per visible runtime run. */
export const transcriptArtifactReferenceChannel = defineChannel({
  request: requestCap(
    z
      .object({
        runs: z
          .array(z.object({ runtimeRunId: runtimeIdSchema, taskId: runtimeIdSchema }).strict())
          .min(1)
          .max(TRANSCRIPT_ARTIFACT_REFERENCE_LIMIT)
          .refine(
            (runs) => new Set(runs.map((run) => run.runtimeRunId)).size === runs.length,
            'Run ids must be unique'
          ),
      })
      .strict(),
    'Transcript-artifact-list request'
  ),
  response: responseCap(
    z
      .object({
        references: z
          .array(transcriptArtifactReferenceSchema)
          .max(TRANSCRIPT_ARTIFACT_REFERENCE_LIMIT),
      })
      .strict(),
    'Transcript-artifact-list response'
  ),
});
