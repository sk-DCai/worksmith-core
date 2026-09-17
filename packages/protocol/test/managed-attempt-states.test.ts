import { describe, expect, it } from 'vitest';
import {
  MANAGED_ATTEMPT_MAX_BYTES,
  managedAttemptDiagnosticSchema,
  managedAttemptErrorSchema,
  managedAttemptEventSchema,
  managedModelPartSchema,
  managedPromptSchema,
  managedThinkingMetadataSchema,
} from '../src/entities/managed-attempt.js';

const diagnostic = {
  attemptId: 'attempt_one',
  state: 'refused',
  failure: 'provider_refused',
  usage: null,
  route: {
    requestedProvider: 'bedrock',
    actualProvider: null,
    actualModel: null,
    credentialType: null,
  },
  gatewayGenerationId: null,
  gatewayCost: null,
} as const;

describe('managed attempt outcome states', () => {
  it('carries a refused state and its failure class, and leaves both optional for completion', () => {
    expect(managedAttemptDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
    const { failure: _failure, ...completed } = { ...diagnostic, state: 'completed' as const };
    expect(managedAttemptDiagnosticSchema.parse(completed)).toEqual(completed);
    expect(
      managedAttemptEventSchema.safeParse({ type: 'error', code: 'attempt_refused' }).success
    ).toBe(true);
  });

  it('refuses an invented state, failure class or refusal detail', () => {
    for (const invalid of [
      { ...diagnostic, state: 'failed' },
      { ...diagnostic, failure: 'no_model_access_in_eu_west_1' },
      { ...diagnostic, failure: 'Provider said: rate limited' },
    ])
      expect(managedAttemptDiagnosticSchema.safeParse(invalid).success).toBe(false);
    expect(
      managedAttemptErrorSchema.safeParse({
        error: 'reauthentication_required',
        dispatch: 'not_dispatched',
        detail: 'the vendor said the token was bad',
      }).success
    ).toBe(false);
  });

  it('returns the session refusal word on an attempt error body too', () => {
    const body = {
      error: 'tester_not_allowed',
      dispatch: 'not_dispatched',
      detail: 'not_a_tester',
    } as const;
    expect(managedAttemptErrorSchema.parse(body)).toEqual(body);
    expect(
      managedAttemptErrorSchema.parse({
        error: 'attempt_refused',
        dispatch: 'not_dispatched',
        diagnostic,
      }).diagnostic?.failure
    ).toBe('provider_refused');
  });
});

// The strict thinking metadata carries exactly three opaque continuity fields
// per provider namespace. `redactedContent` is the documented Bedrock member
// (Sol returns its encrypted reasoning there); it rides beside the legacy
// `redactedData` and is never a door for arbitrary provider options.
describe('managed thinking metadata', () => {
  const opaque = 'SYNTHETIC_REDACTED_CONTENT_NOT_REAL_BYTES';
  it('accepts redactedContent exactly, beside signature and legacy redactedData', () => {
    const value = {
      amazonBedrock: { redactedContent: opaque },
      bedrock: { redactedContent: opaque, signature: 'sig' },
      anthropic: { redactedData: 'legacy', signature: 'sig' },
    };
    expect(managedThinkingMetadataSchema.parse(value)).toEqual(value);
    const part = { type: 'reasoning-end', id: '0', providerMetadata: value } as const;
    expect(managedModelPartSchema.parse(part)).toEqual(part);
    const prompt = [
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: '', providerOptions: value }],
      },
    ] as const;
    expect(managedPromptSchema.parse(prompt)).toEqual(prompt);
  });
  it('still rejects arbitrary metadata, wrong types and oversized opaque values', () => {
    for (const invalid of [
      { bedrock: { redactedContent: opaque, cacheControl: { type: 'ephemeral' } } },
      { bedrock: { redacted_content: opaque } },
      { gateway: { redactedContent: opaque } },
      { bedrock: { redactedContent: 42 } },
      { bedrock: { redactedContent: ['a'] } },
      { bedrock: { redactedContent: 'x'.repeat(MANAGED_ATTEMPT_MAX_BYTES + 1) } },
    ])
      expect(managedThinkingMetadataSchema.safeParse(invalid).success).toBe(false);
    expect(
      managedModelPartSchema.safeParse({
        type: 'reasoning-end',
        id: '0',
        providerMetadata: { bedrock: { redactedContent: opaque, apiKey: 'never' } },
      }).success
    ).toBe(false);
  });
});
