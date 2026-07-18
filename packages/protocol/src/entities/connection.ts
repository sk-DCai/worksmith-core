import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

export const connectionStatusSchema = z.enum(['connected', 'disconnected', 'expired', 'error']);
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const secretRefSchema = z
  .string()
  .regex(
    /^(?:keychain|safe-storage):connection:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i,
    'Secret references must be app-generated connection handles'
  );
export type SecretRef = z.infer<typeof secretRefSchema>;

export const connectionSchema = z
  .object({
    id: idSchema,
    providerId: idSchema,
    accountLabel: z.string().min(1),
    status: connectionStatusSchema,
    secretRef: secretRefSchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type Connection = z.infer<typeof connectionSchema>;

export const folderGrantSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    path: z.string().min(1),
    read: z.boolean(),
    write: z.boolean(),
    grantedAt: isoTimestampSchema,
  })
  .strict();
export type FolderGrant = z.infer<typeof folderGrantSchema>;
