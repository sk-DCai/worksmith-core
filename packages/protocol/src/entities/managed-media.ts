import { z } from 'zod';
import { managedAttemptDiagnosticSchema, managedAttemptRequestSchema } from './managed-attempt.js';

export const MANAGED_MEDIA_MAX_BYTES = 36 * 1024 * 1024;
export const MANAGED_MEDIA_RESPONSE_MAX_BYTES = 48 * 1024 * 1024;
const managedMediaInputSchema = z.discriminatedUnion('modality', [
  z
    .object({
      modality: z.literal('image-gen'),
      request: z
        .object({
          prompt: z.string().min(1).max(32_000),
          size: z.enum(['1024x1024', '1024x1536', '1536x1024']).optional(),
          count: z.number().int().min(1).max(4).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      modality: z.literal('video-gen'),
      request: z
        .object({
          prompt: z.string().min(1).max(32_000),
          seconds: z.number().int().min(1).max(30).optional(),
          resolution: z.string().min(1).max(32).optional(),
          aspectRatio: z.string().min(1).max(32).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      modality: z.literal('tts'),
      request: z
        .object({
          text: z.string().min(1).max(32_000),
          voice: z.string().min(1).max(256).optional(),
          format: z.enum(['mp3', 'wav', 'opus']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      modality: z.literal('stt'),
      request: z
        .object({
          fileName: z.string().min(1).max(256),
          mediaType: z.string().min(1).max(128),
          byteLength: z
            .number()
            .int()
            .min(1)
            .max(25 * 1024 * 1024),
          language: z.string().min(1).max(32).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export const managedMediaAttemptRequestSchema = managedAttemptRequestSchema
  .pick({
    version: true,
    runId: true,
    attemptId: true,
    stepIndex: true,
    modelId: true,
  })
  .extend({
    maxOutputTokens: z.literal(1),
    media: managedMediaInputSchema,
    audioBase64: z
      .string()
      .max(35 * 1024 * 1024)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
      .refine((value) => value.length % 4 === 0, 'Invalid base64 length')
      .optional(),
  })
  .strict();
export type ManagedMediaAttemptRequest = z.infer<typeof managedMediaAttemptRequestSchema>;
export const managedMediaResultSchema = z
  .object({
    version: z.literal(1),
    modality: z.enum(['image-gen', 'video-gen', 'tts', 'stt']),
    files: z
      .array(
        z
          .object({
            base64: z
              .string()
              .min(1)
              .max(MANAGED_MEDIA_RESPONSE_MAX_BYTES)
              .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
              .refine((value) => value.length % 4 === 0, 'Invalid base64 length'),
            mediaType: z.enum([
              'image/png',
              'image/jpeg',
              'image/webp',
              'video/mp4',
              'audio/mpeg',
              'audio/wav',
              'audio/ogg',
            ]),
          })
          .strict()
      )
      .max(4),
    text: z.string().max(1_048_576).optional(),
    diagnostic: managedAttemptDiagnosticSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.modality === 'stt'
        ? value.text === undefined || value.files.length !== 0
        : value.files.length === 0 ||
          value.files.some(
            (file) =>
              !file.mediaType.startsWith(
                value.modality === 'image-gen'
                  ? 'image/'
                  : value.modality === 'video-gen'
                    ? 'video/'
                    : 'audio/'
              )
          )
    )
      ctx.addIssue({ code: 'custom', message: 'Media result disagrees with its kind' });
  });
