import { describe, expect, it } from 'vitest';
import { startRunRequestSchema } from '../src/index.js';

const startRequest = {
  clientRequestId: 'skill-choice-start-1',
  taskId: 'skill-choice-task-1',
  projectId: null,
  inputMessageId: 'skill-choice-input-1',
  content: 'Use /spreadsheets for this.',
  provider: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', options: {} },
} as const;

describe('start-run skill choices', () => {
  it('keeps the field absent for typed text and older callers', () => {
    expect('skillIds' in startRunRequestSchema.parse(startRequest)).toBe(false);
  });

  it('carries an explicit empty or full-id-only selection beside the original text', () => {
    for (const skillIds of [
      [],
      ['worksmith:spreadsheets'],
      ['worksmith:spreadsheets', 'pack:invoice-extraction'],
    ]) {
      const parsed = startRunRequestSchema.parse({ ...startRequest, skillIds });
      expect(parsed.skillIds).toEqual(skillIds);
      expect(parsed.content).toBe(startRequest.content);
    }
  });

  it('refuses duplicate, malformed, path and body-shaped selections', () => {
    for (const skillIds of [
      ['worksmith:spreadsheets', 'worksmith:spreadsheets'],
      ['spreadsheets'],
      ['worksmith:../spreadsheets'],
      ['/tmp/SKILL.md'],
      [{ id: 'worksmith:spreadsheets', body: 'untrusted instructions' }],
      'worksmith:spreadsheets',
    ]) {
      expect(startRunRequestSchema.safeParse({ ...startRequest, skillIds }).success).toBe(false);
    }
  });

  it('keeps large selections available for per-turn budget refusals', () => {
    const skillIds = Array.from({ length: 40 }, (_, index) => `pack:skill-${index}`);
    expect(startRunRequestSchema.parse({ ...startRequest, skillIds }).skillIds).toEqual(skillIds);
  });
});
