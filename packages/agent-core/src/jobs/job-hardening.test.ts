import { describe, expect, it } from 'vitest';
import { planEffectRecovery } from './effect-recovery.js';
import { normalizeEffectTarget, type TrustedFileTargetFacts } from './effect-target.js';
import {
  checkpointKeySchema,
  effectKey,
  jobIdSchema,
  operationIntentIdSchema,
} from './job-identity.js';

const golden = {
  jobId: 'job-雪',
  checkpointKey: 'checkpoint-🌿',
  toolIdentity: 'publication:code.publish:é',
  normalizedTarget: '/granted/résumé-雪.txt',
  inputHash: '3c139c1faed720a1deab2bd60a124b7f3e9a1b4fdf3afaf958daf32c265b842b',
};

describe('hardened job contracts', () => {
  it('pins the same Unicode golden SHA-256 key as the DB admission test', async () => {
    expect(
      await effectKey({
        ...golden,
        jobId: jobIdSchema.parse(golden.jobId),
        checkpointKey: checkpointKeySchema.parse(golden.checkpointKey),
      })
    ).toBe('effect:v1:db2bce0805cacff4f800d04687789a6a14198775e97a67a7afdfaeaa2818cba4');
  });

  it('refuses interior empty segments in both trusted paths, preserving directory and root normalization', () => {
    const facts: TrustedFileTargetFacts = {
      kind: 'file',
      volumeId: 'volume',
      canonicalPath: '/granted/file',
      comparisonPath: '/granted/file',
      targetKind: 'file',
      resolution: 'existing',
      requestedTrailingSeparator: false,
    };
    for (const path of ['/granted//file', '//granted/file', '/granted///nested/file']) {
      expect(() => normalizeEffectTarget({ ...facts, canonicalPath: path })).toThrow();
      expect(() => normalizeEffectTarget({ ...facts, comparisonPath: path })).toThrow();
    }
    const directory = {
      ...facts,
      targetKind: 'directory' as const,
      canonicalPath: '/granted/folder/',
      comparisonPath: '/granted/folder///',
      requestedTrailingSeparator: true,
    };
    expect(normalizeEffectTarget(directory)).toBe(
      normalizeEffectTarget({ ...directory, comparisonPath: '/granted/folder' })
    );
    expect(normalizeEffectTarget({ ...directory, canonicalPath: '/', comparisonPath: '/' })).toBe(
      '["file","volume","/"]'
    );
  });

  it('routes replacement-parked uncertainty through provider re-entry, reconciliation, then surfacing', () => {
    const intent = {
      intentId: operationIntentIdSchema.parse('parked'),
      ordinal: 0,
      kind: 'app-call' as const,
      state: 'uncertain' as const,
      denied: false,
      receiptJson: null,
      recoveryPolicy: 'provider-idempotent' as const,
      providerIdempotencyKey: 'parked',
      providerIdempotencyScope: 'account/action',
      providerIdempotencyExpiresAt: '2026-09-24T10:10:00.000Z',
    };
    expect(planEffectRecovery([intent], '2026-09-24T10:01:00.000Z').actions[0]?.action).toBe(
      'provider-idempotent-reentry'
    );
    expect(planEffectRecovery([intent], '2026-09-24T10:10:00.000Z').actions[0]?.action).toBe(
      'reconcile'
    );
    expect(
      planEffectRecovery([{ ...intent, recoveryPolicy: 'reconcile' }], '2026-09-24T10:01:00.000Z')
        .actions[0]?.action
    ).toBe('reconcile');
    expect(
      planEffectRecovery(
        [{ ...intent, reconciliation: 'inconclusive' }],
        '2026-09-24T10:10:00.000Z'
      ).actions[0]?.action
    ).toBe('surface-uncertain');
    expect(
      planEffectRecovery([{ ...intent, denied: true }], '2026-09-24T10:01:00.000Z').actions[0]
        ?.action
    ).toBe('preserve-denial');
  });
});
