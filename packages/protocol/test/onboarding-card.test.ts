import { describe, expect, it } from 'vitest';
import {
  ONBOARDING_ACTION_IDS,
  ONBOARDING_CARDS,
  onboardingAction,
  onboardingActionIdSchema,
  readSetupAnswer,
  transcriptAppendKey,
  transcriptInteractivePartFromUiPart,
  transcriptSetupCardPartSchema,
} from '../src/index.js';

/**
 * L7-2 (ruling D1): the set-up cards Worksmith itself draws. Every option is a
 * typed action from ONE closed catalogue, so what a click may write is decided
 * here, by the app, and never by the words on the card.
 */
describe('the onboarding card catalogue', () => {
  it('is closed: three cards, a skip each, each action on exactly one card', () => {
    expect(Object.keys(ONBOARDING_CARDS)).toEqual(['setup.posture', 'setup.tone', 'setup.kind']);
    const onCards = Object.values(ONBOARDING_CARDS).flatMap((card) => [
      ...card.options.map((option) => option.actionId),
      card.skip.actionId,
    ]);
    expect([...onCards].sort()).toEqual([...ONBOARDING_ACTION_IDS].sort());
    expect(new Set(onCards).size).toBe(onCards.length);
    expect(onboardingActionIdSchema.safeParse('setup.posture.always').success).toBe(false);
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
    // Its one action carries only the confirm effect, which the plain writer refuses.
    const confirms = Object.values(ONBOARDING_CARDS).flatMap((card) =>
      card.options.filter((option) => option.effect.kind === 'confirm-full-access')
    );
    expect(confirms.map((option) => option.actionId)).toEqual(['setup.posture.full-access']);
  });

  // CL-634 ruling 1: tone is one fixed catalogue sentence, never model words.
  it('gives each tone one fixed sentence to append, and each skip no write at all', () => {
    for (const option of ONBOARDING_CARDS['setup.tone'].options) {
      expect(option.effect.kind).toBe('tone');
      if (option.effect.kind === 'tone') expect(option.effect.sentence.length).toBeLessThan(100);
    }
    for (const card of Object.values(ONBOARDING_CARDS)) {
      expect(card.skip).toMatchObject({ label: 'Skip', effect: { kind: 'skip' } });
      expect(card.allowFreeText).toBe(false);
    }
  });

  it('finds a card’s skip as its own action, and only on that card', () => {
    expect(onboardingAction('setup.tone', 'setup.tone.skip')?.effect).toEqual({ kind: 'skip' });
    expect(onboardingAction('setup.posture', 'setup.tone.skip')).toBeNull();
  });

  it('spells the card and answer keys once, per agent and card', () => {
    expect(transcriptAppendKey.onboardingCard({ agentId: 'a1', cardId: 'setup.tone' })).toBe(
      'onboarding-card:a1:setup.tone'
    );
    expect(transcriptAppendKey.onboardingAnswer({ agentId: 'a1', cardId: 'setup.tone' })).toBe(
      'onboarding-answer:a1:setup.tone'
    );
  });

  it('refuses an action that is not on the card it claims, or a card that does not exist', () => {
    expect(onboardingAction('setup.posture', 'setup.posture.approve-in-granted')?.label).toBe(
      'Just do it'
    );
    expect(onboardingAction('setup.posture', 'setup.tone.brief')).toBeNull();
    expect(onboardingAction('setup.kind', 'setup.posture.approve-in-granted')).toBeNull();
    expect(onboardingAction('setup.kind', 'setup.posture.full-access')).toBeNull();
    expect(onboardingAction('setup.folder', 'setup.posture.skip')).toBeNull();
  });
});

describe('the setup-card transcript part', () => {
  it('names its card by id and nothing else: its answer is the person’s own row', () => {
    expect(
      transcriptSetupCardPartSchema.parse({ type: 'setup-card', cardId: 'setup.tone' })
    ).toEqual({ type: 'setup-card', cardId: 'setup.tone' });
    expect(
      readSetupAnswer({
        parts: [{ type: 'setup-answer', cardId: 'setup.tone', actionId: 'setup.tone.warm' }],
      })
    ).toEqual({ type: 'setup-answer', cardId: 'setup.tone', actionId: 'setup.tone.warm' });
    // An answer naming another card's action is no answer.
    expect(
      readSetupAnswer({
        parts: [{ type: 'setup-answer', cardId: 'setup.tone', actionId: 'setup.posture.skip' }],
      })
    ).toBeNull();
  });

  it('refuses an unknown card, and words standing in for the catalogue', () => {
    expect(
      transcriptSetupCardPartSchema.safeParse({ type: 'setup-card', cardId: 'setup.folder' })
        .success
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
