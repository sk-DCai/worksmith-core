import { describe, expect, it } from 'vitest';
import {
  PDF_PAGE_RENDER_LIMITS,
  pdfPageRenderRequestSchema,
  pdfPageRenderResultSchema,
} from '../src/index.js';

/** L5-3: the page-image contract's bounds, as the wire enforces them. */
describe('the page-image contract', () => {
  it('asks for one to twenty pages, numbered from one, at a bounded scale', () => {
    expect(pdfPageRenderRequestSchema.parse({ pages: [1, 2] })).toEqual({
      pages: [1, 2],
      scale: 1,
    });
    const tooMany = Array.from({ length: PDF_PAGE_RENDER_LIMITS.maxPages + 1 }, (_, i) => i + 1);
    for (const request of [
      { pages: [] },
      { pages: [0] },
      { pages: tooMany },
      { pages: [1], scale: 5 },
      { pages: [1], path: '/etc/passwd' },
    ]) {
      expect(pdfPageRenderRequestSchema.safeParse(request).success, JSON.stringify(request)).toBe(
        false
      );
    }
  });

  it('carries only PNG data URLs no larger than the long-side cap', () => {
    const image = {
      page: 1,
      width: 2_000,
      height: 1_414,
      png: 'data:image/png;base64,iVBORw0KGgo=',
    };
    const rendered = (over: object) =>
      pdfPageRenderResultSchema.safeParse({
        status: 'rendered',
        pageCount: 1,
        images: [{ ...image, ...over }],
      }).success;
    expect(rendered({})).toBe(true);
    expect(rendered({ width: 2_001 })).toBe(false);
    expect(rendered({ png: 'data:image/svg+xml;base64,PHN2Zz4=' })).toBe(false);
    expect(rendered({ png: 'https://example.com/page.png' })).toBe(false);
  });
});
