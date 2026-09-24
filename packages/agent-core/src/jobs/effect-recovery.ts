import type { EffectKind, IntentState, OperationIntentId } from './job-identity.js';

export const effectRecoveryRules = {
  'file-write': { strategy: 'reconcile-preimage-and-content', blindRetry: false },
  'code-execution': { strategy: 'confined-scratch-after-process-stop', blindRetry: false },
  publication: { strategy: 'reconcile-publication-registry', blindRetry: false },
  'app-call': { strategy: 'provider-idempotency-or-intent-lookup', blindRetry: false },
  message: { strategy: 'provider-idempotency-or-delivery-lookup', blindRetry: false },
} as const satisfies Record<EffectKind, { readonly strategy: string; readonly blindRetry: false }>;

export function canTransitionIntent(
  from: IntentState,
  to: IntentState,
  evidence?: 'applied' | 'not-applied' | 'provider-idempotent'
): boolean {
  if (from === 'allocated') return to === 'executing' || to === 'failed';
  if (from === 'executing') return to === 'succeeded' || to === 'failed' || to === 'uncertain';
  if (from === 'uncertain')
    return (
      (to === 'succeeded' && evidence === 'applied') ||
      (to === 'allocated' && evidence === 'not-applied') ||
      (to === 'executing' && evidence === 'provider-idempotent')
    );
  if (from === 'failed') return to === 'allocated' && evidence === 'not-applied';
  return false;
}

export interface AdmittedEffectForRecovery {
  readonly intentId: OperationIntentId;
  readonly ordinal: number;
  readonly kind: EffectKind;
  readonly state: IntentState;
  readonly denied: boolean;
  readonly receiptJson: string | null;
}

/** Describes recovery only; the runtime must settle every entry before sealing a step. */
export function planEffectRecovery(admitted: readonly AdmittedEffectForRecovery[]) {
  const ordered = [...admitted].sort((left, right) => left.ordinal - right.ordinal);
  const ordinals = new Set<number>();
  const intents = new Set<string>();
  const actions = ordered.map((intent) => {
    if (
      !Number.isSafeInteger(intent.ordinal) ||
      intent.ordinal < 0 ||
      ordinals.has(intent.ordinal) ||
      intents.has(intent.intentId)
    )
      throw new TypeError('Invalid admitted action slot');
    ordinals.add(intent.ordinal);
    intents.add(intent.intentId);
    if (intent.denied)
      return {
        intentId: intent.intentId,
        ordinal: intent.ordinal,
        action: 'preserve-denial' as const,
      };
    if (intent.state === 'succeeded') {
      if (intent.receiptJson === null)
        throw new TypeError('Succeeded intent requires its authoritative receipt');
      return {
        intentId: intent.intentId,
        ordinal: intent.ordinal,
        action: 'reuse-receipt' as const,
      };
    }
    if (intent.state === 'allocated')
      return {
        intentId: intent.intentId,
        ordinal: intent.ordinal,
        action: 'execute-under-fence' as const,
      };
    if (intent.state === 'executing')
      return {
        intentId: intent.intentId,
        ordinal: intent.ordinal,
        action: 'reconcile' as const,
        rule: effectRecoveryRules[intent.kind],
      };
    if (intent.state === 'failed')
      return {
        intentId: intent.intentId,
        ordinal: intent.ordinal,
        action: 'reuse-failure' as const,
      };
    return {
      intentId: intent.intentId,
      ordinal: intent.ordinal,
      action: 'surface-uncertain' as const,
    };
  });
  return {
    mode:
      actions.length === 0
        ? ('own-key-model-redispatch' as const)
        : ('rebuild-recorded-step' as const),
    actions,
  };
}
