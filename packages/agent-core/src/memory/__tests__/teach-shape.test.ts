import { describe, expect, it } from 'vitest';

import { classifyTeachShape, teachDraftFacets } from '../teach-shape.js';

describe('classifyTeachShape', () => {
  it.each([
    'my favorite color is teal',
    'my favourite colour is teal',
    'my preferred editor is vim',
    'my go-to lunch spot is the corner deli',
    'I prefer meetings after 10am',
    "I don't like phone calls",
    'I never want status updates on Fridays',
    'my preference is short summaries',
    'Always cc me on client email',
    'Never book travel without asking',
  ])('reads %j as a preference', (content) => {
    expect(classifyTeachShape(content)).toBe('preference');
  });

  it.each([
    'the fiscal year starts in July',
    'Alice runs sales',
    'the office is in Berlin',
    'the client prefers Net 30 terms',
    'invoices are always sent on the first of the month',
    'we ship on Fridays',
  ])('reads %j as a plain fact', (content) => {
    expect(classifyTeachShape(content)).toBe('fact');
  });
});

describe('teachDraftFacets', () => {
  const defaults = { type: 'fact', modality: 'fact' } as const;

  it('files a stated preference under the preferences category', () => {
    expect(teachDraftFacets('my favorite color is teal', defaults)).toEqual({
      type: 'preference',
      category: 'preferences',
      modality: 'preference',
    });
  });

  it('leaves a plain fact on the caller defaults with no category', () => {
    expect(teachDraftFacets('the fiscal year starts in July', defaults)).toEqual({
      type: 'fact',
      category: null,
      modality: 'fact',
    });
  });

  it('keeps the inline-capture defaults for a plain fact', () => {
    expect(teachDraftFacets('Alice runs sales', { type: 'context', modality: 'fact' })).toEqual({
      type: 'context',
      category: null,
      modality: 'fact',
    });
  });
});
