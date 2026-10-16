import { z } from 'zod';

/** Service-to-main only. Main validates and caches the picture before projecting it. */
export const accountIdentitySchema = z
  .object({
    clerkUserId: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(256).optional(),
    email: z.string().email().max(320).optional(),
    pictureUrl: z.string().url().max(2048).optional(),
  })
  .strict();
export type AccountIdentity = z.infer<typeof accountIdentitySchema>;

/** Renderer-safe identity: no network address or local filesystem path. */
export const sessionIdentitySchema = z
  .object({
    name: z.string().trim().min(1).max(256).optional(),
    email: z.string().email().max(320).optional(),
    pictureStatus: z.enum(['available', 'missing', 'unavailable']).optional(),
    pictureDataUrl: z
      .string()
      .max(43_718)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u)
      .optional(),
  })
  .strict();
export type SessionIdentity = z.infer<typeof sessionIdentitySchema>;
