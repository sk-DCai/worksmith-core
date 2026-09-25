import { describe, expect, it } from 'vitest';
import { PROVIDER_REGISTRY } from '../src/providers/registry.js';
import {
  isResendSafeModelAttempt,
  isResendSafeRoute,
  isRetrySafeDispatchCertainty,
} from '../src/runtime/dispatch-recovery.js';

describe('the shared dispatch-recovery rule (L1-6, CL-285)', () => {
  it('re-sends only on own-key Bedrock and the routes that run on this machine', () => {
    const resendSafe = PROVIDER_REGISTRY.map(({ id }) => id).filter(isResendSafeRoute);
    expect(resendSafe.sort()).toEqual(['bedrock', 'llamacpp', 'lmstudio', 'ollama']);
    for (const providerId of ['worksmith-managed', 'anthropic', 'openai', null, undefined])
      expect(isResendSafeRoute(providerId)).toBe(false);
  });

  it('treats a dispatch as retry-safe only when it provably never produced a second answer', () => {
    for (const certainty of ['pre_acceptance', 'provider_idempotent', 'reconciled'])
      expect(isRetrySafeDispatchCertainty(certainty)).toBe(true);
    for (const certainty of ['accepted', 'partial', 'unknown', null, undefined])
      expect(isRetrySafeDispatchCertainty(certainty)).toBe(false);
  });

  it('lets an interrupted attempt resume by certainty or by route, never otherwise', () => {
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'dispatched',
        dispatchCertainty: 'unknown',
        providerId: 'ollama',
      })
    ).toBe(true);
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'dispatched',
        dispatchCertainty: 'unknown',
        providerId: 'bedrock',
      })
    ).toBe(true);
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'dispatched',
        dispatchCertainty: 'provider_idempotent',
        providerId: 'openai',
      })
    ).toBe(true);
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'dispatched',
        dispatchCertainty: 'unknown',
        providerId: 'worksmith-managed',
      })
    ).toBe(false);
  });

  it('counts an attempt killed at prepared as never sent, on any route (D6 F2)', () => {
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'prepared',
        dispatchCertainty: null,
        providerId: 'worksmith-managed',
      })
    ).toBe(true);
    expect(
      isResendSafeModelAttempt({
        dispatchStage: 'dispatched',
        dispatchCertainty: null,
        providerId: 'worksmith-managed',
      })
    ).toBe(false);
  });
});
