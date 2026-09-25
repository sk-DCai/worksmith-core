import { z } from 'zod';

/**
 * PDF pages as images (L5-3) — what the trusted page renderer takes and gives.
 *
 * Its first consumer is L5-6's `inspect_output`: the model looks at the pages
 * it produced. The renderer runs pdf.js in a hidden, sandboxed window with no
 * Node and no network, and everything it hands back is re-validated here
 * before main believes it — it parsed an untrusted file, so its answer is
 * untrusted too.
 *
 * THE BOUNDS ARE THE POINT. A 900-page PDF at 4× would be gigabytes of PNG; so a
 * call renders at most {@link PDF_PAGE_RENDER_LIMITS.maxPages} pages, and every
 * page is scaled so its long side is at most `maxLongSidePx`, whatever scale
 * was asked for.
 */
export const PDF_PAGE_RENDER_LIMITS = {
  /** Pages one call may render. */
  maxPages: 20,
  /** Longest side of one page image, in pixels. */
  maxLongSidePx: 2_000,
  /** Largest scale a caller may ask for; the long-side cap still applies. */
  maxScale: 4,
  /** Largest PDF the renderer will open: the byte contract's own ceiling. */
  maxDocumentBytes: 64 * 1024 * 1024,
} as const;

/** Pages are numbered from 1, as a reader numbers them. */
export const pdfPageRenderRequestSchema = z
  .object({
    pages: z.array(z.number().int().min(1)).min(1).max(PDF_PAGE_RENDER_LIMITS.maxPages),
    scale: z.number().positive().max(PDF_PAGE_RENDER_LIMITS.maxScale).default(1),
  })
  .strict();
export type PdfPageRenderRequest = z.input<typeof pdfPageRenderRequestSchema>;

/** A PNG as a data URL, which is the only form the hidden page may return. */
export const pngDataUrlSchema = z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);

export const pdfPageImageSchema = z
  .object({
    page: z.number().int().min(1),
    width: z.number().int().min(1).max(PDF_PAGE_RENDER_LIMITS.maxLongSidePx),
    height: z.number().int().min(1).max(PDF_PAGE_RENDER_LIMITS.maxLongSidePx),
    png: pngDataUrlSchema,
  })
  .strict();
export type PdfPageImage = z.infer<typeof pdfPageImageSchema>;

export const pdfPageRenderResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('rendered'),
      /** Pages in the document, so a caller can ask for the rest. */
      pageCount: z.number().int().min(1),
      images: z.array(pdfPageImageSchema).max(PDF_PAGE_RENDER_LIMITS.maxPages),
    })
    .strict(),
  z
    .object({
      status: z.literal('refused'),
      reason: z.enum(['too_large', 'malformed', 'encrypted', 'no_pages', 'timeout']),
    })
    .strict(),
]);
export type PdfPageRenderResult = z.infer<typeof pdfPageRenderResultSchema>;
