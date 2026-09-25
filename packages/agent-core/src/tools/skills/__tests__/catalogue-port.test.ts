import { describe, expect, it } from 'vitest';
import { renderStableSkillIndex } from '../../../prompts/stable-skill-index.js';
import { skillIndexEntrySchema } from '../catalogue-port.js';

describe('attached skill index boundary', () => {
  it('renders a 1024-character spec description in at most 300 characters with an ellipsis', () => {
    const longDescription = 'a'.repeat(1024);
    const entry = skillIndexEntrySchema.parse({
      name: 'pack:pdf-processing',
      description: longDescription,
    });
    expect(entry.description.length).toBe(300);
    expect(entry.description.endsWith('…')).toBe(true);
    const rendered = renderStableSkillIndex([entry]);
    expect(rendered).toContain(`pack:pdf-processing: ${entry.description}`);
    expect(rendered).not.toContain(longDescription);
  });
});
