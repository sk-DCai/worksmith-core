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
      { kind: 'durable' as const, text: '   \x00  ' },
      { kind: 'evidence' as const, text: '' },
    ];
    expect(renderMemoryContextPrompt({ snippets: snippets as never })).toBe('');
  });

  it('renders the durable block with its header only when real items exist', () => {
    const rendered = renderMemoryContextPrompt({
      snippets: [{ kind: 'durable', text: 'The fiscal year ends in April.' } as never],
    });
    expect(rendered).toContain(DURABLE_MEMORY_PROMPT_HEADER);
    expect(rendered).toContain('- The fiscal year ends in April.');
    expect(rendered).not.toContain(RECENT_EVIDENCE_PROMPT_HEADER);
  });
});
