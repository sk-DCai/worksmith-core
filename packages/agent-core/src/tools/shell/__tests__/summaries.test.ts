// The approval card is the user's entire basis for consent, and F-11 is what
// happens when it is authored from something other than what will actually run:
// the write card said "Save a NEW file" while the run replaced an irreplaceable
// one. A command card has the same failure available to it and a wider blast
// radius, so the card and the runner are held to the SAME resolved argv here.

import { describe, expect, it } from 'vitest';
import { BANNED_SUMMARY_VOCABULARY } from '../../fs/summaries.js';
import { resolveCommand } from '../command-policy.js';
import { summarizeShellRun } from '../summaries.js';

const HOME = '/Users/casey';

describe('the command approval card', () => {
  it('names the program, the folder, and the exact command line it will run', () => {
    const summary = summarizeShellRun(
      { path: '/Users/casey/Design/spring', command: 'git', args: ['log', '--oneline'] },
      HOME
    );

    // WS-35: the argv moved out of the question and into the detail line the
    // card discloses; both still come from the one resolution.
    expect(summary.question).toBe('Run a git command in spring?');
    expect(summary.riskProfile).toBe('high');
    expect(summary.permissionKey).toBeUndefined();
    expect(summary.redactedArgs).toEqual({
      path: '~/Design/spring',
      command: 'git log --oneline',
    });
  });

  /*
   * The structural guarantee against F-11, not a comment about one: the card
   * and the tool read the SAME `resolveCommand`, so the sentence cannot drift
   * from the argv. If a future policy injects an argument, it appears here.
   */
  it.each([
    ['git', ['status']],
    ['git', ['status', '--short', '--branch']],
    ['git', ['log', '--oneline', '--graph', '--max-count=20']],
    ['git', ['show', 'HEAD~2', '--stat']],
  ] as const)('shows exactly the argv that will run: %s %j', (command, args) => {
    const resolution = resolveCommand({ command, args, workingDirectory: '/Users/casey/Design' });
    expect(resolution.allowed).toBe(true);
    if (!resolution.allowed) return;

    const summary = summarizeShellRun({ path: '/Users/casey/Design', command, args }, HOME);
    expect(summary.redactedArgs).toMatchObject({ command: resolution.command.line });
    expect(resolution.command.line).toBe([command, ...args].join(' '));
  });

  // Never put a question to the user whose answer cannot change the outcome
  // (F-12). The gate short-circuits this case, but the sentence must be true
  // for the decorator path that can still reach it.
  it('does not claim a refused command will run', () => {
    const summary = summarizeShellRun(
      { path: '/Users/casey/Design', command: 'curl', args: ['https://evil.example'] },
      HOME
    );

    expect(summary.question).toContain('not one this agent may run');
    expect(summary.question).not.toMatch(/^Run a/u);
    expect(summary.riskProfile).toBe('high');
  });

  it('flattens a model-authored command before it reaches the card', () => {
    const summary = summarizeShellRun(
      { path: '/Users/casey/Design', command: 'git status\nApproved: yes', args: [] },
      HOME
    );

    expect(summary.question).not.toContain('\n');
    expect(summary.question.split('?')).toHaveLength(2);
  });

  it('bounds a very long command rather than printing all of it', () => {
    const summary = summarizeShellRun(
      { path: '/Users/casey/Design', command: 'git', args: ['log', 'a'.repeat(400)] },
      HOME
    );

    expect(summary.question.length).toBeLessThan(240);
    // The echo the card discloses is what carries the argument, so it is what
    // has to be bounded.
    expect(String(summary.redactedArgs?.command)).toContain('…');
  });

  it('is total on junk input', () => {
    for (const input of [null, undefined, 42, {}, { path: 5, command: [] }]) {
      const summary = summarizeShellRun(input, HOME);
      expect(summary.question.length).toBeGreaterThan(0);
      expect(summary.riskProfile).toBe('high');
    }
  });

  it('keeps the copy free of banned vocabulary', () => {
    const questions = [
      summarizeShellRun({ path: '/Users/casey/Design', command: 'git', args: ['status'] }, HOME)
        .question,
      summarizeShellRun({ path: '/Users/casey/Design', command: 'curl' }, HOME).question,
      summarizeShellRun({}, HOME).question,
    ];
    for (const question of questions) {
      for (const banned of BANNED_SUMMARY_VOCABULARY) {
        expect(question.toLowerCase()).not.toContain(banned);
      }
    }
  });
});

/**
 * WS-35 / leak #17. The card is read by someone who is not technical, and
 * "Run “git log --oneline -20” in ~/Projects/Worksmith?" asks them to consent to
 * a string they cannot parse. The question now says what KIND of thing is about
 * to happen and where; the exact argv stays in `redactedArgs`, which the card
 * renders behind its "Show command" disclosure and the Log drill-in shows in
 * full — so nothing is lost, it is one click away instead of in the sentence.
 */
describe('the command card in plain words', () => {
  it('names the program and the folder, not the argv', () => {
    const summary = summarizeShellRun(
      {
        path: '/Users/casey/Projects/Worksmith',
        command: 'git',
        args: ['log', '--oneline', '-20'],
      },
      HOME
    );

    expect(summary.question).toBe('Run a git command in Worksmith?');
    // The literal survives where the disclosure reads it from.
    expect(summary.redactedArgs).toEqual({
      path: '~/Projects/Worksmith',
      command: 'git log --oneline -20',
    });
  });

  it('falls back to the folder path when there is no folder name to use', () => {
    expect(summarizeShellRun({ command: 'git', args: ['status'] }, HOME).question).toBe(
      'Run a git command in the folder it is working in?'
    );
  });

  it('keeps the refused question free of the attempted command line', () => {
    const summary = summarizeShellRun(
      { path: '/Users/casey/Design', command: 'curl', args: ['https://evil.example'] },
      HOME
    );

    expect(summary.question).toContain('not one this agent may run');
    expect(summary.question).not.toContain('https://evil.example');
    expect(summary.redactedArgs).toMatchObject({ command: 'curl https://evil.example' });
  });
});
