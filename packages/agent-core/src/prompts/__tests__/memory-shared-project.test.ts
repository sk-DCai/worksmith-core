// L8-4: facts shared on a project reach the prompt in their own block, fenced as
// a colleague's knowledge and naming who noted each, after the agent's own.

import { describe, expect, it } from 'vitest';
import {
  DURABLE_MEMORY_PROMPT_HEADER,
  renderMemoryContextPrompt,
  SHARED_MEMORY_PROMPT_HEADER,
  UNTRUSTED_MEMORY_NOTICE,
  UNTRUSTED_MEMORY_OPEN,
} from '../memory-context-prompt.js';

const OWN = 'The weekly report goes out every Monday morning.';
const SHARED = "The client's currency is GBP for every price list.";

describe('shared project memory in the prompt', () => {
  it('renders the agent’s own facts first, then colleagues’ facts, fenced and attributed', () => {
    const prompt = renderMemoryContextPrompt({
      snippets: [
        { kind: 'durable', text: OWN, provenanceKind: 'taught' },
        {
          kind: 'durable',
          text: SHARED,
          provenanceKind: 'taught',
          sharedBy: { agentName: 'Atlas', self: false },
        },
      ],
    });
    const own = prompt.indexOf(DURABLE_MEMORY_PROMPT_HEADER);
    const shared = prompt.indexOf(SHARED_MEMORY_PROMPT_HEADER);
    expect(own).toBeGreaterThanOrEqual(0);
    expect(shared).toBeGreaterThan(own);
    // The agent's own taught fact is prose; the colleague's is fenced data.
    expect(prompt.slice(own, shared)).toContain(`- ${OWN}`);
    expect(prompt.slice(shared)).toContain(UNTRUSTED_MEMORY_NOTICE);
    expect(prompt.slice(shared)).toContain(`- Atlas noted: ${UNTRUSTED_MEMORY_OPEN}${SHARED}`);
  });

  it('says "You noted" for a fact the recalling agent itself shared', () => {
    const prompt = renderMemoryContextPrompt({
      snippets: [
        {
          kind: 'durable',
          text: SHARED,
          provenanceKind: 'taught',
          sharedBy: { agentName: 'Atlas', self: true },
        },
      ],
    });
    expect(prompt).toContain(`- You noted: ${UNTRUSTED_MEMORY_OPEN}${SHARED}`);
    expect(prompt).not.toContain(DURABLE_MEMORY_PROMPT_HEADER);
  });

  it('renders no shared block without shared facts (the prompt is unchanged)', () => {
    const prompt = renderMemoryContextPrompt({
      snippets: [{ kind: 'durable', text: OWN, provenanceKind: 'taught' }],
    });
    expect(prompt).toBe(`${DURABLE_MEMORY_PROMPT_HEADER}\n- ${OWN}`);
  });
});
