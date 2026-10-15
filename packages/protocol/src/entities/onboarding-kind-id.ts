/** Shared by creation and the onboarding card without a dependency on agent data. */
export const ONBOARDING_KIND_IDS = ['website', 'spreadsheets', 'invoices'] as const;
export type OnboardingKindId = (typeof ONBOARDING_KIND_IDS)[number];
