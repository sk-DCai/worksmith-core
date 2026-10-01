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

/** The ceiling a vendor account id may not exceed, shared by both projections. */
export const VENDOR_ACCOUNT_ID_CHARACTERS = 128;

/**
 * The VENDOR's own id for the account behind a connection (a Composio `ca_…`),
 * or `''` when the row does not know it — every connection minted before account
 * identity existed, and the offline fixture path, which has no vendor at all.
 *
 * Opaque on purpose: it is the vendor's namespace, so the only rules stated here
 * are the ones a durable, loggable, splice-into-a-request string has to obey.
 * Empty is a legitimate VALUE rather than a missing field, because "this row is
 * unpinned" is a fact the reader must be able to see and act on; a nullable
 * field would say the same thing while letting a caller forget to ask.
 */
export const vendorAccountIdSchema = z
  .string()
  .max(VENDOR_ACCOUNT_ID_CHARACTERS)
  // Refused, never stripped. This string decides WHICH account a call reaches,
  // and a sanitizer would quietly re-point the connection at a different one.
  .regex(/^\P{Cc}*$/u, 'A vendor account id contains no control characters');

export const connectionSchema = z
  .object({
    id: idSchema,
    providerId: idSchema,
    accountLabel: z.string().min(1),
    vendorAccountId: vendorAccountIdSchema,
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
    /** The real folder: what the gate enforces and a narrowing or revoke names. */
    path: z.string().min(1),
    /**
     * `path` as a person may see it, when that differs: a home folder's path
     * from the home folder down (`~/Documents`, never `/home/priya/…`). Absent
     * when `path` names no one's home. The folder access list and the Log's
     * "Allowed by" line paint this, never the raw path (FOOTPRINT-HOVER-4).
     */
    pathDisplay: z.string().min(1).optional(),
    /**
     * The folder's NAME beside `pathDisplay`: the last segment of the real path,
     * or `~` exactly when it IS a home folder (FOOTPRINT-HOVER-2 v1.2).
     */
    labelDisplay: z.string().min(1).optional(),
    read: z.boolean(),
    write: z.boolean(),
    grantedAt: isoTimestampSchema,
  })
  .strict();
export type FolderGrant = z.infer<typeof folderGrantSchema>;
