import { z } from 'zod';
import { agentActivityModelSelectionSchema } from './agent-activity-model.js';

export const BOT_MODEL_KINDS = [
  'chat',
  'tasks',
  'fast',
  'image-gen',
  'video-gen',
  'tts',
  'stt',
  'music-gen',
] as const;
const botModelKindSchema = z.enum(BOT_MODEL_KINDS);
export type BotModelKind = z.infer<typeof botModelKindSchema>;
const botKindDefaultSchema = z
  .object({
    status: z.enum(['ready', 'connect', 'unread']),
    selection: agentActivityModelSelectionSchema.nullable(),
    message: z.string().min(1).max(512),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.status === 'ready') !== (value.selection !== null))
      context.addIssue({ code: 'custom', message: 'Only a ready kind has a model selection' });
  });
export type BotKindDefault = z.infer<typeof botKindDefaultSchema>;
export const botKindDefaultsSchema = z.record(botModelKindSchema, botKindDefaultSchema);
export type BotKindDefaults = z.infer<typeof botKindDefaultsSchema>;
