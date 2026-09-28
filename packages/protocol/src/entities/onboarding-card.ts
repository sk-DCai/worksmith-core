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
 *
 * TONE IS A FIXED SENTENCE (CL-634 ruling 1). A tone action appends one
 * sentence from this catalogue to the agent's instructions: the app writes it
 * and the person's click is the consent, so no model rewrite and no second card.
 * SKIP IS AN ACTION (ruling 5): each card has one that writes nothing.
 */

export const ONBOARDING_CARD_IDS = ['setup.posture', 'setup.tone'] as const;
export const onboardingCardIdSchema = z.enum(ONBOARDING_CARD_IDS);
export type OnboardingCardId = z.infer<typeof onboardingCardIdSchema>;

export const ONBOARDING_ACTION_IDS = [
  'setup.posture.approve-in-granted',
  'setup.posture.ask-before-changes',
  'setup.posture.skip',
  'setup.tone.brief',
  'setup.tone.warm',
  'setup.tone.formal',
  'setup.tone.skip',
] as const;
export const onboardingActionIdSchema = z.enum(ONBOARDING_ACTION_IDS);
export type OnboardingActionId = z.infer<typeof onboardingActionIdSchema>;

/**
 * What choosing an action writes: a posture (never `full-access`), one fixed
 * tone sentence appended to the instructions, or nothing (`skip`).
 */
export type OnboardingEffect =
  | { readonly kind: 'posture'; readonly posture: Exclude<ApprovalPosture, 'full-access'> }
  | { readonly kind: 'tone'; readonly sentence: string }
  | { readonly kind: 'skip' };

/**
 * The description every new agent is born with, until it describes itself
 * (L7-2 PR B). The driver reads an EXACT match of it as "not yet described",
 * and only to decide when to draw the first set-up card; the card and answer
 * rows are the record of progress, so setting this text again later restarts
 * nothing.
 */
export const ONBOARDING_SEED_DESCRIPTION = 'Still being set up.';

/**
 * The task every set-up turn of an agent runs under (L7-2 PR B). A fixed id, so
 * the desk can open the new agent's chat on it before the utility's first
 * turn lands: the conversation is the agent's either way.
 */
export const onboardingTaskId = (agentId: string): string => `onboarding-${agentId}`;

/** The words a skip reads as, in the person's answer row. */
export const ONBOARDING_SKIP_LABEL = 'Skip';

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
  /** The card's skip (the ✕): an action like any other, which writes nothing. */
  readonly skip: OnboardingOption;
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
    skip: {
      actionId: 'setup.posture.skip',
      label: ONBOARDING_SKIP_LABEL,
      effect: { kind: 'skip' },
    },
    allowFreeText: false,
  },
  'setup.tone': {
    id: 'setup.tone',
    title: 'How should I sound when we talk?',
    options: [
      {
        actionId: 'setup.tone.brief',
        label: 'Straight & brief',
        effect: { kind: 'tone', sentence: 'Keep your replies short and to the point.' },
      },
      {
        actionId: 'setup.tone.warm',
        label: 'Warm & casual',
        effect: { kind: 'tone', sentence: 'Be warm and casual when you talk with me.' },
      },
      {
        actionId: 'setup.tone.formal',
        label: 'More formal',
        effect: { kind: 'tone', sentence: 'Keep a formal, professional tone.' },
      },
    ],
    skip: { actionId: 'setup.tone.skip', label: ONBOARDING_SKIP_LABEL, effect: { kind: 'skip' } },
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
  const { options, skip } = ONBOARDING_CARDS[card.data];
  return [...options, skip].find((option) => option.actionId === actionId) ?? null;
}

/** How a set-up card was settled: the action chosen (a skip is an action too). */
export const onboardingCardAnswerSchema = z
  .object({ kind: z.literal('action'), actionId: onboardingActionIdSchema })
  .strict();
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
  .object({ type: z.literal('setup-card'), cardId: onboardingCardIdSchema })
  .strict();
export type TranscriptSetupCardPart = z.infer<typeof transcriptSetupCardPartSchema>;

/**
 * The part the person's answer row carries beside its words (the label): which
 * card it answers and the action that ran. Transcript bodies never change
 * (C-14), so a card is ANSWERED when this row exists; the renderer reads it
 * back to draw the card collapsed.
 */
export const transcriptSetupAnswerPartSchema = z
  .object({
    type: z.literal('setup-answer'),
    cardId: onboardingCardIdSchema,
    actionId: onboardingActionIdSchema,
  })
  .strict();
export type TranscriptSetupAnswerPart = z.infer<typeof transcriptSetupAnswerPartSchema>;

/** The set-up answer a row carries, or null (read under C-13's fail-open rule). */
export function readSetupAnswer(body: {
  readonly parts: readonly unknown[];
}): TranscriptSetupAnswerPart | null {
  for (const part of body.parts) {
    const parsed = transcriptSetupAnswerPartSchema.safeParse(part);
    if (parsed.success && onboardingAction(parsed.data.cardId, parsed.data.actionId) !== null) {
      return parsed.data;
    }
  }
  return null;
}

/** `agents.onboardingAction`: one click on a set-up card (L7-2). */
export const onboardingActionRequestSchema = z
  .object({
    agentId: z.string().min(1).max(128),
    cardId: z.string().min(1).max(64),
    actionId: z.string().min(1).max(64),
  })
  .strict();
export type OnboardingActionRequest = z.infer<typeof onboardingActionRequestSchema>;

/**
 * What a click did. A refusal is a plain outcome, not an error: the card is not
 * open (never drawn, or already answered with another action), the pair is not
 * in the catalogue, the agent is gone, or the tone sentence would not fit the
 * 2,000-character instructions. `already_applied` is the same click replayed.
 */
export const onboardingActionResultSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.enum(['applied', 'already_applied']),
      actionId: onboardingActionIdSchema,
      label: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      outcome: z.literal('refused'),
      reason: z.enum([
        'unknown_action',
        'agent_not_found',
        'card_not_open',
        'card_answered',
        'instructions_full',
      ]),
    })
    .strict(),
]);
export type OnboardingActionResult = z.infer<typeof onboardingActionResultSchema>;

type OnboardingRefusalReason = Extract<OnboardingActionResult, { outcome: 'refused' }>['reason'];

/**
 * What a set-up card says when its click did not take effect (#451 D6): one
 * plain sentence per refusal the writer returns, and one for a click that never
 * reached it. The card reopens beside it, so the person can choose again.
 */
export const ONBOARDING_REFUSAL_TEXT: Readonly<
  Record<OnboardingRefusalReason | 'not_saved', string>
> = {
  unknown_action: "That choice isn't available any more.",
  agent_not_found: "This agent isn't here any more, so nothing was changed.",
  card_not_open: "This question isn't open any more, so nothing was changed.",
  card_answered: 'This question was already answered another way.',
  instructions_full:
    "Its instructions are at their 2,000-character limit, so the tone wasn't added. Shorten them in the agent's settings, or choose Skip.",
  not_saved: "That didn't save. Try again.",
};
