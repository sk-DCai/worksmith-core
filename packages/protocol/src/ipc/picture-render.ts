import { z } from 'zod';
import { outputVersionReferenceSchema } from '../entities/output-registration.js';
import { pngDataUrlSchema } from './page-render.js';

/**
 * Pictures of a workbook's grid and of a site (L5-6b, CL-351): what the two
 * trusted main renderers beside L5-3's page renderer take and give.
 *
 * - The GRID renderer draws each asked-for sheet's used range with the side
 *   panel's own grid, in a hidden sandboxed window, from the workbook bytes the
 *   request carries.
 * - The SITE capturer screenshots one registered site version, named by id,
 *   through the loopback preview server (L5-2) at each asked-for width, in a
 *   hidden sandboxed window that may load nothing but that one origin.
 *
 * Whatever comes back is re-validated here before the utility believes it.
 */
export const PICTURE_RENDER_LIMITS = {
  /** Pictures one answer may carry: the model's own per-call bound. */
  maxImages: 8,
  /** Longest side of one picture, in pixels. */
  maxLongSidePx: 2_000,
  /** Screenshot widths one request may name, in CSS pixels. */
  maxWidths: 4,
  minWidthPx: 320,
  /** The widths a site is captured at when none are named: a desktop and a phone. */
  defaultWidths: [1_440, 390],
} as const;

export const siteCaptureWidthsSchema = z
  .array(
    z.number().int().min(PICTURE_RENDER_LIMITS.minWidthPx).max(PICTURE_RENDER_LIMITS.maxLongSidePx)
  )
  .min(1)
  .max(PICTURE_RENDER_LIMITS.maxWidths);

/** Sheets by position, from 0; at most one picture's worth each. */
export const gridRenderSheetsSchema = z
  .array(z.number().int().min(0).max(255))
  .min(1)
  .max(PICTURE_RENDER_LIMITS.maxImages);

/** One site version, by id, and the widths to capture it at. */
export const siteCaptureRequestSchema = z
  .object({ version: outputVersionReferenceSchema, widths: siteCaptureWidthsSchema })
  .strict();
export type SiteCaptureRequest = z.infer<typeof siteCaptureRequestSchema>;

export const pictureImageSchema = z
  .object({
    /** What the picture shows: `sheet "Budget"`, `1440 px wide`. */
    label: z.string().min(1).max(120),
    width: z.number().int().min(1).max(PICTURE_RENDER_LIMITS.maxLongSidePx),
    height: z.number().int().min(1).max(PICTURE_RENDER_LIMITS.maxLongSidePx),
    png: pngDataUrlSchema,
  })
  .strict();
export type PictureImage = z.infer<typeof pictureImageSchema>;

export const pictureRenderResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('rendered'),
      images: z.array(pictureImageSchema).min(1).max(PICTURE_RENDER_LIMITS.maxImages),
    })
    .strict(),
  z
    .object({
      status: z.literal('refused'),
      /**
       * `busy`: main already holds its bound for this session, or the child is
       * not ready; `unavailable`: main could not serve the version (it went
       * away, or is not a site).
       */
      reason: z.enum(['too_large', 'malformed', 'timeout', 'busy', 'unavailable']),
    })
    .strict(),
]);
export type PictureRenderResult = z.infer<typeof pictureRenderResultSchema>;
