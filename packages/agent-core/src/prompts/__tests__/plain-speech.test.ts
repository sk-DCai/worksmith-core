import { describe, expect, it } from 'vitest';

import { createDefaultPromptBuilder } from '../../turn-loop/default-prompt-builder.js';
import {
  MESSAGING_VOICE_PERSONA_LATCH,
  MESSAGING_VOICE_PLAIN_SPEECH,
  MESSAGING_VOICE_SECTION,
} from '../messaging-voice.js';

/**
 * The audit's WS-13: an agent's own reply carried "id `schedule-83d20dbe`",
 * "(HTTP 200)" and "`linear-pricing-baseline.md`" to a reader the product is
 * built for — someone who is not technical. Nothing in the prompt had ever told
 * the model who it was talking to, and the ids reach it honestly (the schedule
 * tools hand them over so it can call them again), so it repeated them.
 */

const build = async () =>
  createDefaultPromptBuilder().build({
    agentId: 'agent-sol',
    conversationId: 'conv-1',
    userPrompt: 'did the watcher run?',
    digestSnippets: [],
    designSystem: null,
    skillContextSection: null,
    agentPersona: 'You are Sol. Dry, direct, allergic to filler.',
    nowMs: Date.parse('2026-09-14T15:32:00Z'),
    timeZone: 'Europe/London',
  });

describe('plain-speech guidance', () => {
  it('names the reader before it names the rules', () => {
    expect(MESSAGING_VOICE_PLAIN_SPEECH.split('. ')[0]).toBe(
      'The person you are talking to is not technical'
    );
  });

  it('forbids each string the audit caught on screen', () => {
    for (const forbidden of [
      'schedule-',
      'cron',
      'HTTP status codes',
      'file paths',
      'model or provider ids',
      'tool names',
      'JSON',
    ]) {
      expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain(forbidden);
    }
  });

  it('teaches the replacement for each one, not only the ban', () => {
    // A rule that only forbids leaves the model with nothing to say instead.
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('every day at 9:30');
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('I loaded the page');
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('I couldn’t reach the site');
  });

  /**
   * The rule is about what the model SAYS, never about what it may read. Tool
   * results carry the ids the next call needs, and a model that decided those
   * were forbidden would stop being able to pause a routine it had just made.
   */
  it('scopes the ban to the reply, not to the tool results', () => {
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('Tool results');
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('yours to use');
  });

  /**
   * The ban has to yield to a direct question. Without this clause a model that
   * follows the rule well would dodge "where exactly is that file?" — the one
   * moment the literal IS the answer — and the user would be told the title of
   * a file they had just asked the path of.
   */
  it('lets a direct request for the literal be answered', () => {
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain(
      'If they ask for the exact path, id or code, give it — once, plainly.'
    );
    // Immediately before the tool-results carve-out, so the two exceptions to
    // the ban read together rather than a paragraph apart.
    expect(MESSAGING_VOICE_PLAIN_SPEECH.indexOf('If they ask for the exact path')).toBeLessThan(
      MESSAGING_VOICE_PLAIN_SPEECH.indexOf('Tool results')
    );
  });

  it('reaches every composed prompt, directly before the persona latch', async () => {
    const prompt = await build();
    const plain = prompt.indexOf(MESSAGING_VOICE_PLAIN_SPEECH);
    const latch = prompt.indexOf(MESSAGING_VOICE_PERSONA_LATCH);
    expect(plain).toBeGreaterThan(-1);
    expect(latch).toBeGreaterThan(plain);
    expect(MESSAGING_VOICE_SECTION).toContain(MESSAGING_VOICE_PLAIN_SPEECH);
  });

  /**
   * The latch still demands the file be named; this part only says which form
   * of the name. Both must be readable together without the model having to
   * pick a winner, so the plain-speech clause states the form explicitly.
   */
  it('reconciles with the latch demand that a file be named', () => {
    expect(MESSAGING_VOICE_PERSONA_LATCH).toContain('Say the filename plainly');
    expect(MESSAGING_VOICE_PLAIN_SPEECH).toContain('by its title');
  });
});
