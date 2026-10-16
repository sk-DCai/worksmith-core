import { z } from 'zod';
import { RUNTIME_LIMITS, runtimeIdSchema, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';

// Fixed sentences only: filesystem errors and native paths never become error text.
const errorSchema = z.discriminatedUnion('code', [
  z
    .object({ code: z.literal('not_found'), message: z.literal('This attachment was not found.') })
    .strict(),
  z
    .object({ code: z.literal('gone'), message: z.literal('This file is no longer available.') })
    .strict(),
  z
    .object({
      code: z.literal('write_failed'),
      message: z.literal('The file could not be saved. Try another location.'),
    })
    .strict(),
]);
const response = <Value extends z.ZodTypeAny>(value: Value) =>
  withSerializedByteCap(
    z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), value }).strict(),
      z.object({ ok: z.literal(false), error: errorSchema }).strict(),
    ]),
    RUNTIME_LIMITS.responseBytes,
    'Attachment-save response'
  );

export const transcriptSaveChannels = {
  saveAttachment: defineChannel({
    request: z.object({ messageId: runtimeIdSchema, artifactId: runtimeIdSchema }).strict(),
    response: response(
      z.discriminatedUnion('saved', [
        z.object({ saved: z.literal(true), path: z.string().min(1).max(4_096) }).strict(),
        z.object({ saved: z.literal(false) }).strict(),
      ])
    ),
  }),
  /** A native path is accepted here only after main recorded a successful save in this session. */
  revealSaved: defineChannel({
    request: z.object({ path: z.string().min(1).max(4_096) }).strict(),
    response: response(z.object({ revealed: z.literal(true) }).strict()),
  }),
} as const;
