import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

/**
 * Quick-chat history + transcripts for the docked Chat panel
 * (ARCHITECTURE.md §14; design-reference §06 Part B). A ChatEntry is a row in
 * the "Recent chats" / History list; ChatMessage is one turn in a transcript.
 */

export const chatMessageRoleSchema = z.enum(['user', 'assistant']);
export type ChatMessageRole = z.infer<typeof chatMessageRoleSchema>;

export const chatMessageSchema = z.object({
  id: idSchema,
  role: chatMessageRoleSchema,
  text: z.string(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export const chatEntrySchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  /** Relative-date label rendered on the right of the row, e.g. "Yesterday", "2d". */
  relativeDate: z.string().min(1),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  /** The recorded transcript, present for chats that have been opened/replayed. */
  messages: z.array(chatMessageSchema).default([]),
});
export type ChatEntry = z.infer<typeof chatEntrySchema>;
