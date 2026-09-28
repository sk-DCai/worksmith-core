import { describe, expect, it } from 'vitest';
import {
  createTranscriptProviderOverrideBody,
  readTranscriptProviderOverride,
  transcriptProviderOverrideBodySchema,
} from '../src/index.js';

const part = {
  reason: 'own_key_unattended',
  fromProviderId: 'worksmith-managed',
  fromModelId: 'gpt-5.6-sol',
  toProviderId: 'bedrock',
  toModelId: 'us.openai.gpt-6-sol',
  sourceId: 'bedrock-source',
  sourceRevision: 'a'.repeat(64),
} as const;
describe('provider override history', () => {
  it('new notices name the default Opus 5.5 model (M-1)', () => {
    const body = createTranscriptProviderOverrideBody({
      ...part,
      toModelId: 'global.anthropic.claude-opus-5-5',
    });
    expect(body.text).toContain('Claude Opus 5.5');
    expect(readTranscriptProviderOverride(body)?.toModelId).toBe(
      'global.anthropic.claude-opus-5-5'
    );
  });
  it('keeps naming GPT-6 Sol on notices written while Sol was the default', () => {
    const body = createTranscriptProviderOverrideBody(part);
    expect(body.text).toContain('GPT-6 Sol');
    expect(readTranscriptProviderOverride(body)?.toModelId).toBe('us.openai.gpt-6-sol');
  });
  it('retains historical 5.6 notices without relabelling their model', () => {
    const body = {
      v: 1,
      parts: [{ type: 'provider-override', ...part, toModelId: 'us.openai.gpt-5.6-sol' }],
      text: 'This run uses GPT-5.6 Sol on your AWS Bedrock key because you are not signed in to Worksmith.',
    };
    const parsed = transcriptProviderOverrideBodySchema.parse(body);
    expect(readTranscriptProviderOverride(parsed)?.toModelId).toBe('us.openai.gpt-5.6-sol');
    expect(parsed.text).toBe(body.text);
    expect(
      transcriptProviderOverrideBodySchema.safeParse({
        ...body,
        text: createTranscriptProviderOverrideBody(part).text,
      }).success
    ).toBe(false);
  });
});
