import { describe, expect, it } from 'vitest';
import {
  SKILL_FRAGMENT_ID_MAX,
  SKILL_REFUSAL_FRAGMENT_PREFIX,
  START_RUN_SKILL_IDS_MAX,
  startRunRequestSchema,
  USAGE_FRAGMENT_NAME_MAX,
  usageFragmentsSchema,
} from '../src/index.js';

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

  it('accepts sixteen choices and rejects seventeen before per-turn reads', () => {
    expect(START_RUN_SKILL_IDS_MAX).toBe(16);
    const skillIds = Array.from(
      { length: START_RUN_SKILL_IDS_MAX },
      (_, index) => `pack:skill-${index}`
    );
    expect(startRunRequestSchema.parse({ ...startRequest, skillIds }).skillIds).toEqual(skillIds);
    expect(
      startRunRequestSchema.safeParse({ ...startRequest, skillIds: [...skillIds, 'pack:skill-16'] })
        .success
    ).toBe(false);
  });

  it('fits a refusal fragment at 97 characters and rejects 98 through 128', () => {
    expect(USAGE_FRAGMENT_NAME_MAX).toBe(120);
    expect(SKILL_REFUSAL_FRAGMENT_PREFIX).toBe('volatile:skill-refused:');
    expect(SKILL_FRAGMENT_ID_MAX).toBe(
      USAGE_FRAGMENT_NAME_MAX - SKILL_REFUSAL_FRAGMENT_PREFIX.length
    );
    const id97 = `pack:${'a'.repeat(SKILL_FRAGMENT_ID_MAX - 'pack:'.length)}`;
    expect(id97).toHaveLength(97);
    expect(startRunRequestSchema.parse({ ...startRequest, skillIds: [id97] }).skillIds).toEqual([
      id97,
    ]);
    expect(
      usageFragmentsSchema.safeParse([
        {
          name: `${SKILL_REFUSAL_FRAGMENT_PREFIX}${id97}`,
          hash: `sha256:${'a'.repeat(64)}`,
        },
      ]).success
    ).toBe(true);
    for (const length of [98, 128]) {
      const id = `pack:${'a'.repeat(length - 5)}`;
      expect(id).toHaveLength(length);
      expect(startRunRequestSchema.safeParse({ ...startRequest, skillIds: [id] }).success).toBe(
        false
      );
    }
  });
});
