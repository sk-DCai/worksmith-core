import { describe, expect, it } from 'vitest';

import {
  DURABLE_MEMORY_PROMPT_HEADER,
  RECENT_EVIDENCE_PROMPT_HEADER,
  renderMemoryContextPrompt,
} from '../memory-context-prompt.js';

describe('renderMemoryContextPrompt', () => {
  it('renders nothing at all when there are no snippets — a bare section header must never reach the prompt', () => {
    // Small models parrot skeleton headers into their output (observed live
    // 2026-07-22 on a fresh profile: the model regurgitated the durable header
    // and invented "memories" under it).
    expect(renderMemoryContextPrompt({ snippets: [] })).toBe('');
  });

  it('renders nothing when every snippet sanitizes to empty', () => {
    const snippets = [
      { kind: 'durable' as const, text: '   \u0000\u0007  ' },
      { kind: 'evidence' as const, text: '' },
    ];
    expect(renderMemoryContextPrompt({ snippets: snippets as never })).toBe('');
  });

  it('renders nothing when a legacy snippet is repetitive junk', () => {
    const text = Array.from({ length: 12 }, () => 'alpha beta gamma').join(' ');
    expect(renderMemoryContextPrompt({ snippets: [{ kind: 'durable', text } as never] })).toBe('');
  });

  it('renders repetitive content when the user explicitly pinned it', () => {
    const text = Array.from({ length: 12 }, () => 'alpha beta gamma').join(' ');
    const rendered = renderMemoryContextPrompt({
      snippets: [{ kind: 'durable', text, pinnedByUser: true, provenanceKind: 'taught' }],
    });
    expect(rendered).toContain(text);
  });

  it('renders the durable block with its header only when real items exist', () => {
    const rendered = renderMemoryContextPrompt({
      snippets: [
        { kind: 'durable', text: 'The fiscal year ends in April.', provenanceKind: 'taught' },
      ],
    });
    expect(rendered).toContain(DURABLE_MEMORY_PROMPT_HEADER);
    expect(rendered).toContain('- The fiscal year ends in April.');
    expect(rendered).not.toContain(RECENT_EVIDENCE_PROMPT_HEADER);
  });
});
