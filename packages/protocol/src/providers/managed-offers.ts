import offers from './managed-offers.json' with { type: 'json' };
/** Reviewed identities only; live account.catalogue supplies route/pricing/availability. */
export const MANAGED_MODEL_OFFERS: readonly {
  id: string;
  name: string;
  kind: string;
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
}[] = Object.freeze(offers.map((row) => Object.freeze(row)));
