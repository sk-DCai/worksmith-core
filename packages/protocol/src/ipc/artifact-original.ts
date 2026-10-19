import { z } from 'zod';
import { publicErrorSchema, publicResponseSchema } from '../runtime/index.js';
import { artifactContentSchema } from './artifact-content.js';
import { PDF_PAGE_RENDER_LIMITS } from './page-render.js';

/** Original bytes are structured-cloned, never JSON-encoded. */
export const artifactOriginalUnavailableReasonSchema = z.enum([
  'not-authorized',
  'not-found',
  'snapshot-size-limit',
  'legacy-bytes-unavailable',
  'history-integrity-unconfirmed',
  'too-large',
  'not-a-document',
  'not-registered',
  'content-changed',
  'preview-refused',
  'busy',
]);

export const artifactOriginalSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('document'),
      format: z.enum(['pdf', 'docx']),
      bytes: z
        .instanceof(Uint8Array)
        .refine(
          (bytes) => bytes.byteLength <= PDF_PAGE_RENDER_LIMITS.maxDocumentBytes,
          'Original document exceeds the viewer ceiling'
        ),
    })
    .strict(),
  z
    .object({
      kind: z.literal('unavailable'),
      reason: artifactOriginalUnavailableReasonSchema,
    })
    .strict(),
]);
export type ArtifactOriginal = z.infer<typeof artifactOriginalSchema>;

/** One read, one parsed projection, and an original matching those exact bytes.
 * The content retains its JSON response cap; the binary has its own 64 MiB cap.
 */
const contentResponseSchema = publicResponseSchema(artifactContentSchema);
export const artifactReadWithOriginalResponseSchema = z
  .discriminatedUnion('ok', [
    z
      .object({
        ok: z.literal(true),
        value: z
          .object({ content: artifactContentSchema, original: artifactOriginalSchema })
          .strict(),
      })
      .strict(),
    z.object({ ok: z.literal(false), error: publicErrorSchema }).strict(),
  ])
  .superRefine((response, ctx) => {
    if (response.ok && response.value.original.kind === 'document') {
      const { content, original } = response.value;
      if (
        content.status !== 'document' ||
        content.document.kind !== 'prose' ||
        content.document.format !== original.format ||
        content.byteLength !== original.bytes.byteLength
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Original must match the accepted prose preview',
        });
      }
    }
    if (
      response.ok &&
      !contentResponseSchema.safeParse({
        ok: true,
        value: response.value.content,
      }).success
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Artifact content exceeds its response cap',
      });
    }
  });
export type ArtifactReadWithOriginalResponse = z.infer<
  typeof artifactReadWithOriginalResponseSchema
>;
