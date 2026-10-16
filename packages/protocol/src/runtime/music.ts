import { z } from 'zod';

/** Shared tool and dispatch bounds for MiniMax's text-to-music API. */
export const musicGenerationInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(2_000),
    lyrics: z.string().trim().min(1).max(3_500).optional(),
    instrumental: z.boolean().optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.instrumental === true ? input.lyrics === undefined : input.lyrics !== undefined,
    { message: 'Supply lyrics for a song, or choose instrumental music without lyrics.' }
  );

/** A successful configuration read; missing/loading reads must not imply availability. */
export const musicAvailabilitySchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), reason: z.null(), detail: z.string().max(500) }).strict(),
  z
    .object({
      available: z.literal(false),
      reason: z.enum(['no_gateway_models', 'managed_media_unavailable', 'minimax_not_connected']),
      detail: z.string().max(500),
    })
    .strict(),
]);
export type MusicAvailability = z.infer<typeof musicAvailabilitySchema>;
