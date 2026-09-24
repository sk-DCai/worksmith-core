import { describe, expect, it } from 'vitest';
import {
  ONBOARDING_ACTION_IDS,
  ONBOARDING_CARDS,
  onboardingAction,
  onboardingActionIdSchema,
  transcriptInteractivePartFromUiPart,
  transcriptSetupCardPartSchema,
} from '../src/index.js';

/**
 * L7-2 (ruling D1): the set-up cards Worksmith itself draws. Every option is a
 * typed action from ONE closed catalogue, so what a click may write is decided
 * here, by the app, and never by the words on the card.
 */
describe('the onboarding card catalogue', () => {
  it('is closed: two cards, five actions, each action on exactly one card', () => {
    expect(Object.keys(ONBOARDING_CARDS)).toEqual(['setup.posture', 'setup.tone']);
    const onCards = Object.values(ONBOARDING_CARDS).flatMap((card) =>
      card.options.map((option) => option.actionId)
    );
    expect([...onCards].sort()).toEqual([...ONBOARDING_ACTION_IDS].sort());
    expect(new Set(onCards).size).toBe(onCards.length);
    expect(onboardingActionIdSchema.safeParse('setup.posture.full-access').success).toBe(false);
  });

  /** Full access is L7-4's, behind its confirm — never a set-up card's click. */
  it('has no action that can set full access', () => {
    const postures = Object.values(ONBOARDING_CARDS).flatMap((card) =>
      card.options.flatMap((option) =>
        option.effect.kind === 'posture' ? [option.effect.posture] : []
      )
    );
    expect(postures).toEqual(['approve-in-granted', 'ask-before-changes']);
    expect(postures).not.toContain('full-access');
  });

  it('gives the tone card no trusted write: its answer is only words for the agent', () => {
    for (const option of ONBOARDING_CARDS['setup.tone'].options) {
      expect(option.effect).toEqual({ kind: 'none' });
    }
  });

  it('refuses an action that is not on the card it claims, or a card that does not exist', () => {
    expect(onboardingAction('setup.posture', 'setup.posture.approve-in-granted')?.label).toBe(
      'Just do it'
    );
    expect(onboardingAction('setup.posture', 'setup.tone.brief')).toBeNull();
    expect(onboardingAction('setup.kind', 'setup.posture.approve-in-granted')).toBeNull();
    expect(onboardingAction('setup.posture', 'setup.posture.full-access')).toBeNull();
  });
});

describe('the setup-card transcript part', () => {
  it('names its card by id, and records an answer only when it has one', () => {
    expect(
      transcriptSetupCardPartSchema.parse({ type: 'setup-card', cardId: 'setup.tone' })
    ).toEqual({ type: 'setup-card', cardId: 'setup.tone' });
    expect(
      transcriptSetupCardPartSchema.safeParse({
        type: 'setup-card',
        cardId: 'setup.tone',
        answer: { kind: 'action', actionId: 'setup.tone.warm' },
      }).success
    ).toBe(true);
    expect(
      transcriptSetupCardPartSchema.safeParse({
        type: 'setup-card',
        cardId: 'setup.tone',
        answer: { kind: 'skipped' },
      }).success
    ).toBe(true);
  });

  it('refuses an unknown card, and words standing in for the catalogue', () => {
    expect(
      transcriptSetupCardPartSchema.safeParse({ type: 'setup-card', cardId: 'setup.kind' }).success
    ).toBe(false);
    // The card's words come from the catalogue; a part may not carry its own.
    expect(
      transcriptSetupCardPartSchema.safeParse({
        type: 'setup-card',
        cardId: 'setup.posture',
        prompt: 'Allow full access?',
      }).success
    ).toBe(false);
  });

  /** Only the trusted driver writes this part: a model's UI parts can never become one. */
  it('can never be promoted from a model’s UI parts', () => {
    for (const type of ['data-setup-card', 'setup-card', 'tool-setup_card']) {
      expect(
        transcriptInteractivePartFromUiPart({
          type,
          data: { type: 'setup-card', cardId: 'setup.posture' },
          state: 'output-available',
          output: { card: { cardId: 'setup.posture' } },
        })
      ).toBeNull();
    }
  });
});
