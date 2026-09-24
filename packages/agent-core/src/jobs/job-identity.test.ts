import { describe, expect, it } from 'vitest';
import { canTransitionIntent, effectRecoveryRules, planEffectRecovery } from './effect-recovery.js';
import { normalizeEffectTarget, type TrustedFileTargetFacts } from './effect-target.js';
import {
  canonicalEffectJson,
  checkpointKeySchema,
  effectKey,
  hashEffectJson,
  jobIdSchema,
  operationIntentIdSchema,
} from './job-identity.js';

const file: TrustedFileTargetFacts = {
  kind: 'file',
  volumeId: 'volume-1',
  canonicalPath: '/Granted/Report.txt',
  comparisonPath: '/granted/report.txt',
  resolution: 'existing',
  targetKind: 'file',
  requestedTrailingSeparator: false,
};

describe('job effect identity', () => {
  it('uses stable job/checkpoint identity across runs while separating targets and inputs', async () => {
    const input = {
      jobId: jobIdSchema.parse('child-task'),
      checkpointKey: checkpointKeySchema.parse('checkpoint-1'),
      toolIdentity: 'file-write:fs.write:workspace',
      normalizedTarget: normalizeEffectTarget(file),
      inputHash: (await hashEffectJson({ content: 'hello' })).hash,
    };
    const original = await effectKey({ ...input, ...{ runId: 'run-1', toolCallId: 'call-1' } });
    expect(
      await effectKey({ ...input, ...{ runId: 'replacement-run', toolCallId: 'different-call' } })
    ).toBe(original);
    expect(
      await effectKey({
        ...input,
        normalizedTarget: normalizeEffectTarget({ ...file, comparisonPath: '/granted/other.txt' }),
      })
    ).not.toBe(original);
    expect(
      await effectKey({ ...input, inputHash: (await hashEffectJson({ content: 'changed' })).hash })
    ).not.toBe(original);
    expect(await effectKey({ ...input, jobId: jobIdSchema.parse('different-task') })).not.toBe(
      original
    );
  });

  it('canonicalizes independent of locale, insertion order and integer-key enumeration', async () => {
    const a = { z: 1, '10': 'ten', '2': 'two', ä: 2, A: 3 };
    expect(canonicalEffectJson(a)).toBe('{"10":"ten","2":"two","A":3,"z":1,"ä":2}');
    expect(await hashEffectJson(a)).toEqual(
      await hashEffectJson({ A: 3, ä: 2, '2': 'two', '10': 'ten', z: 1 })
    );
    for (const invalid of [
      NaN,
      Infinity,
      undefined,
      new Date(),
      new Map(),
      new Set(),
      { value: undefined },
      { [Symbol('hidden')]: 1 },
      Array(2),
      '\ud800',
    ]) {
      expect(() => canonicalEffectJson(invalid)).toThrow();
    }
    let invoked = false;
    expect(() =>
      canonicalEffectJson({
        get unsafe() {
          invoked = true;
          return 1;
        },
      })
    ).toThrow();
    expect(invoked).toBe(false);
    // UTF-16 would place the supplementary character first; UTF-8 places it last.
    expect(canonicalEffectJson({ '\u{10000}': 1, '\ue000': 2 })).toBe('{"\ue000":2,"\u{10000}":1}');
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(() => canonicalEffectJson(cyclic)).toThrow();
    expect(() => canonicalEffectJson('x'.repeat(262_145))).toThrow();
  });

  it('length-delimits UTF-8 tuple fields rather than ambiguous joined identifiers', async () => {
    const base = {
      jobId: jobIdSchema.parse('job'),
      checkpointKey: checkpointKeySchema.parse('checkpoint'),
      inputHash: (await hashEffectJson(null)).hash,
    };
    expect(
      await effectKey({ ...base, toolIdentity: 'message:a:b', normalizedTarget: 'c' })
    ).not.toBe(await effectKey({ ...base, toolIdentity: 'message:a', normalizedTarget: 'b:c' }));
  });
});

describe('trusted normalization facts (no OS resolution claim)', () => {
  it('converges resolver-issued symlink/case aliases without lowercasing raw paths', () => {
    expect(normalizeEffectTarget(file)).toBe(
      normalizeEffectTarget({ ...file, canonicalPath: '/Granted/report.TXT' })
    );
    expect(
      normalizeEffectTarget({
        ...file,
        comparisonPath: '/Granted/Report.txt',
      })
    ).not.toBe(normalizeEffectTarget(file));
    // A symlink and a .. traversal must have ALREADY converged at C2's resolver.
    expect(normalizeEffectTarget({ ...file, resolution: 'verified-ancestor' })).toBe(
      normalizeEffectTarget(file)
    );
    expect(() =>
      normalizeEffectTarget({ ...file, canonicalPath: '/Granted/link/../Report.txt' })
    ).toThrow();
    expect(() =>
      normalizeEffectTarget({ ...file, comparisonPath: '/Granted/../Report.txt' })
    ).toThrow();
    expect(() => normalizeEffectTarget({ ...file, resolution: 'unknown' as 'existing' })).toThrow();
  });

  it('keeps missing variants distinct until C2 resolves an existing OS spelling', async () => {
    const missing = {
      ...file,
      resolution: 'verified-ancestor' as const,
      comparisonPath: '/granted/Report.txt',
    };
    const variant = { ...missing, comparisonPath: '/granted/report.txt' };
    const originalTarget = normalizeEffectTarget(missing);
    const variantTarget = normalizeEffectTarget(variant);
    expect(originalTarget).not.toBe(variantTarget);
    const input = {
      jobId: jobIdSchema.parse('job'),
      checkpointKey: checkpointKeySchema.parse('checkpoint'),
      toolIdentity: 'publication:code.publish:workspace',
      inputHash: (await hashEffectJson({ content: 'same' })).hash,
    };
    expect(await effectKey({ ...input, normalizedTarget: originalTarget })).not.toBe(
      await effectKey({ ...input, normalizedTarget: variantTarget })
    );
    // C2 may later resolve both to one physical file/version lineage. Admission
    // retains each recorded target/key; this pure function cannot rewrite it.
    expect(
      normalizeEffectTarget({
        ...variant,
        resolution: 'existing',
        comparisonPath: missing.comparisonPath,
      })
    ).toBe(originalTarget);
    expect(variantTarget).not.toBe(originalTarget);
    expect(normalizeEffectTarget({ ...missing, comparisonPath: '/granted/Résumé.txt' })).toContain(
      'Résumé.txt'
    );
  });

  it('normalizes only directory trailing slashes and refuses file trailing slashes', () => {
    const directory = {
      ...file,
      targetKind: 'directory' as const,
      comparisonPath: '/granted/folder///',
      requestedTrailingSeparator: true,
    };
    expect(normalizeEffectTarget(directory)).toBe(
      normalizeEffectTarget({ ...directory, comparisonPath: '/granted/folder' })
    );
    expect(() => normalizeEffectTarget({ ...file, requestedTrailingSeparator: true })).toThrow();
    expect(() => normalizeEffectTarget({ ...file, comparisonPath: '/granted/file/' })).toThrow();
  });

  it('separates authority and resource identities for app, message and scratch effects', () => {
    const target = {
      kind: 'app' as const,
      provider: 'drive',
      accountId: 'account-1',
      resourceId: 'folder-1',
    };
    expect(normalizeEffectTarget(target)).not.toBe(
      normalizeEffectTarget({ ...target, accountId: 'account-2' })
    );
    expect(normalizeEffectTarget(target)).not.toBe(
      normalizeEffectTarget({ ...target, kind: 'message' })
    );
  });
});

describe('unsealed plan recovery', () => {
  const now = '2026-09-24T10:00:00.000Z';
  const intent = {
    intentId: operationIntentIdSchema.parse('intent-1'),
    ordinal: 0,
    kind: 'publication' as const,
    state: 'succeeded' as const,
    denied: false,
    receiptJson: '{"version":1}',
  };

  it('keeps identical occurrences as ordered slots and never authorizes a denied call', () => {
    const plan = planEffectRecovery(
      [
        {
          ...intent,
          ordinal: 1,
          intentId: operationIntentIdSchema.parse('intent-2'),
          state: 'allocated',
          denied: true,
        },
        intent,
      ],
      now
    );
    expect(plan.mode).toBe('rebuild-recorded-step');
    expect(plan.actions.map((action) => action.action)).toEqual([
      'reuse-receipt',
      'preserve-denial',
    ]);
    expect(plan.actions.map((action) => action.ordinal)).toEqual([0, 1]);
    expect(planEffectRecovery([], now).mode).toBe('own-key-model-redispatch');
    expect(() => planEffectRecovery([intent, intent], now)).toThrow();
  });

  it('requires kind-specific reconciliation or truthful uncertainty, never blind retry', () => {
    expect(planEffectRecovery([{ ...intent, state: 'executing' }], now).actions[0]?.action).toBe(
      'reconcile'
    );
    expect(
      planEffectRecovery([{ ...intent, state: 'uncertain', reconciliation: 'inconclusive' }], now)
        .actions[0]?.action
    ).toBe('surface-uncertain');
    expect(Object.values(effectRecoveryRules).every((rule) => !rule.blindRetry)).toBe(true);
    expect(canTransitionIntent('uncertain', 'executing')).toBe(false);
    expect(canTransitionIntent('uncertain', 'allocated')).toBe(false);
    expect(canTransitionIntent('uncertain', 'allocated', 'not-applied')).toBe(true);
    expect(canTransitionIntent('uncertain', 'executing', 'provider-idempotent')).toBe(true);
    expect(canTransitionIntent('uncertain', 'succeeded', 'applied')).toBe(true);
    expect(canTransitionIntent('succeeded', 'executing', 'provider-idempotent')).toBe(false);
  });
});
