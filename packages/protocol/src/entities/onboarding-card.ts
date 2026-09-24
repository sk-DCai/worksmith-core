import { z } from 'zod';
import type { ApprovalPosture } from './agent.js';

/**
 * The set-up cards Worksmith itself draws while a new agent sets up (L7-2,
 * ruling D1) — one closed catalogue, so what a click may WRITE is decided here,
 * by the app, and never by the words on a card.
 *
 * WHY TYPED ACTIONS. A model-authored `ask_user` card carries labels and
 * nothing else; its answer is words for the model, and it can never cause a
 * trusted write. A set-up card is the app asking, and each of its options is an
 * action id from this catalogue: the trusted side looks the id up here and runs
 * exactly that action's effect. The label is only what the person saw and what
 * reads back as their answer.
 *
 * FULL ACCESS IS NOT HERE. A posture effect is typed to exclude `full-access`,
 * so no set-up card can grant it; L7-4 adds it behind its own confirm.
 */

export const ONBOARDING_CARD_IDS = ['setup.posture', 'setup.tone'] as const;
export const onboardingCardIdSchema = z.enum(ONBOARDING_CARD_IDS);
export type OnboardingCardId = z.infer<typeof onboardingCardIdSchema>;

export const ONBOARDING_ACTION_IDS = [
  'setup.posture.approve-in-granted',
  'setup.posture.ask-before-changes',
  'setup.tone.brief',
  'setup.tone.warm',
  'setup.tone.formal',
] as const;
export const onboardingActionIdSchema = z.enum(ONBOARDING_ACTION_IDS);
export type OnboardingActionId = z.infer<typeof onboardingActionIdSchema>;

/**
 * What choosing an action writes. `none` is an answer that is only words: the
 * label reaches the agent as the person's reply and the agent folds it into its
 * own instructions (`configure_self`, L7-5).
 */
export type OnboardingEffect =
  | { readonly kind: 'posture'; readonly posture: Exclude<ApprovalPosture, 'full-access'> }
  | { readonly kind: 'none' };

export interface OnboardingOption {
  readonly actionId: OnboardingActionId;
  readonly label: string;
  /** The quiet second line, when the choice needs one. */
  readonly detail?: string;
  readonly effect: OnboardingEffect;
}

export interface OnboardingCard {
  readonly id: OnboardingCardId;
  readonly title: string;
  /** In keycap order: A, B, C… */
  readonly options: readonly OnboardingOption[];
  /**
   * A typed answer has no action to run, so a set-up card offers none until
   * the answer path can carry words (the purpose question is the agent's own
   * `ask_user`, which can).
   */
  readonly allowFreeText: false;
}

export const ONBOARDING_CARDS: Readonly<Record<OnboardingCardId, OnboardingCard>> = {
  'setup.posture': {
    id: 'setup.posture',
    title: 'When something comes up, what should I do?',
    options: [
      {
        actionId: 'setup.posture.approve-in-granted',
        label: 'Just do it',
        detail: 'Act first, brief me after',
        effect: { kind: 'posture', posture: 'approve-in-granted' },
      },
      {
        actionId: 'setup.posture.ask-before-changes',
        label: 'Ask before acting',
        detail: 'Propose, wait for a yes',
        effect: { kind: 'posture', posture: 'ask-before-changes' },
      },
    ],
    allowFreeText: false,
  },
  'setup.tone': {
    id: 'setup.tone',
    title: 'How should I sound when we talk?',
    options: [
      { actionId: 'setup.tone.brief', label: 'Straight & brief', effect: { kind: 'none' } },
      { actionId: 'setup.tone.warm', label: 'Warm & casual', effect: { kind: 'none' } },
      { actionId: 'setup.tone.formal', label: 'More formal', effect: { kind: 'none' } },
    ],
    allowFreeText: false,
  },
};

/**
 * The option a click names, or null when the pair is not in the catalogue — a
 * card that does not exist, or an action from another card. The trusted side
 * runs NOTHING for null; the inputs are untyped because they arrive over IPC.
 */
export function onboardingAction(cardId: string, actionId: string): OnboardingOption | null {
  const card = onboardingCardIdSchema.safeParse(cardId);
  if (!card.success) return null;
  return ONBOARDING_CARDS[card.data].options.find((option) => option.actionId === actionId) ?? null;
}

/** How a set-up card was settled: an action chosen, or the question skipped. */
export const onboardingCardAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('action'), actionId: onboardingActionIdSchema }).strict(),
  z.object({ kind: z.literal('skipped') }).strict(),
]);
export type OnboardingCardAnswer = z.infer<typeof onboardingCardAnswerSchema>;

/**
 * The transcript part a set-up card is stored as. It names its card by id and
 * carries NO words: title and options come from {@link ONBOARDING_CARDS}, so a
 * stored part can never present different choices from the ones its actions
 * run. Only the trusted onboarding driver writes it, on a `system`-authored
 * row; it is deliberately not in `transcriptInteractivePartSchema`, the
 * vocabulary a model's UI parts may be promoted into.
 */
export const transcriptSetupCardPartSchema = z
  .object({
    type: z.literal('setup-card'),
    cardId: onboardingCardIdSchema,
    /** Absent while the card is open. */
    answer: onboardingCardAnswerSchema.optional(),
  })
  .strict();
export type TranscriptSetupCardPart = z.infer<typeof transcriptSetupCardPartSchema>;
