import { describe, expect, it } from 'vitest';
import {
  managedAttemptDiagnosticSchema,
  managedAttemptErrorSchema,
  managedAttemptEventSchema,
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
