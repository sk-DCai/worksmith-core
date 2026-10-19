import { describe, expect, it } from 'vitest';
import {
  CHAT_SCOPED_GRANT_PERMISSION_KEYS,
  chatScopedGrantExpressible,
  NON_GRANTABLE_PERMISSION_KEYS,
  standingGrantExpressible,
} from '../src/index.js';

/**
 * `shell.run` shipped (85ce619) and the gate deliberately refuses to mint a
 * standing grant for it: the only grant this system can express is a PATH
 * PATTERN, so "always allow" off one command card would read "any allowlisted
 * program under this folder, forever". Refusing is the safe direction and stays.
 *
 * The renderer still rendered "Always allow this" on those cards, so the button
 * looked live and evaporated on click — F-11/F-59 shaped, and F-12 precedent
 * rates a false record of consent HIGH.
 *
 * This predicate is the single place that fact lives, so the gate and the
 * renderer cannot disagree and no surface has to hardcode a tool name.
 */

describe('standingGrantExpressible', () => {
  it('says no for a command, which is the whole reason it exists', () => {
    expect(standingGrantExpressible('shell.run')).toBe(false);
  });

  it('never remembers running agent code or publishing its output (L3-1)', () => {
    for (const key of ['code.run', 'code.publish']) {
      expect(standingGrantExpressible(key), key).toBe(false);
      expect(NON_GRANTABLE_PERMISSION_KEYS, key).toContain(key);
    }
  });

  it('says yes for the file keys, where a path pattern really is the grant', () => {
    for (const key of ['fs.read', 'fs.write', 'fs.edit', 'fs.overwrite']) {
      expect(standingGrantExpressible(key), key).toBe(true);
    }
  });

  it('says yes for a W1-era approval that carries no key at all', () => {
    // `permissionKey` is additive-optional on `approvalRequestSchema`; an absent
    // key must not silently remove an affordance that used to work.
    expect(standingGrantExpressible(undefined)).toBe(true);
    expect(standingGrantExpressible(null)).toBe(true);
  });

  it('says YES for a capability since W5, because the target now carries the argument', () => {
    // It said no until W5, and the reason was sound: a grant is a pattern over
    // the TARGET, and the arguments are the whole difference between reading one
    // issue and closing every issue. A2's answer was to put the one argument
    // that matters INTO the target (`argument-scope.ts`), so a remembered answer
    // is scoped to the recipient it was given about — and the three-button card
    // comes back on the surface where standing consent matters most, which is
    // the user's own 2026-08-19 call.
    //
    // The old behaviour survives exactly where the old argument still applies: a
    // call this product cannot scope (several recipients, an argument nobody
    // scopes on) carries no scope, matches no scoped rule, and asks again.
    expect(standingGrantExpressible('capability.execute')).toBe(true);
  });

  it('says yes for a capability SEARCH, which is never gated at all', () => {
    expect(standingGrantExpressible('capability.search')).toBe(true);
  });

  it('says no for a fetch, whose grant would have to name an origin', () => {
    // The closest of the three to being expressible — "always allow
    // docs.example.com" is a sentence a user can mean — and still not
    // expressible, because the durable category enum has no member for a
    // website and the pattern would have to match an origin.
    expect(standingGrantExpressible('web.fetch')).toBe(false);
  });

  it('says no for an agent message, whose target is however the model spelled it', () => {
    // The fourth, and the only one that is normally ALLOWED outright — so this
    // card is reached only where a user or a rule turned messaging into a
    // question, which is exactly the case the list has to cover. The recipient
    // is named by the sender as a roster name on one call and an id on the next,
    // so a pattern minted from one spelling silently misses the other; and the
    // category enum has no member for an agent, so the row would claim
    // `folder_access` and record consent about files nobody gave.
    expect(standingGrantExpressible('a2a.message')).toBe(false);
  });

  it('says no for a trigger, whose unattended standing right is not a folder grant', () => {
    expect(standingGrantExpressible('capability.trigger')).toBe(false);
  });

  it('says no for delegation, whose V1 authority is intentionally per-call', () => {
    expect(standingGrantExpressible('runtime.delegate')).toBe(false);
    expect(chatScopedGrantExpressible('runtime.delegate')).toBe(false);
  });

  it("says no for an agent's own routines, delegation's argument over time", () => {
    expect(standingGrantExpressible('schedule.create')).toBe(false);
    expect(standingGrantExpressible('schedule.delete')).toBe(false);
    expect(standingGrantExpressible('schedule.list')).toBe(false);
    expect(standingGrantExpressible('schedule.set_enabled')).toBe(false);
    expect(standingGrantExpressible('schedule.update')).toBe(false);
  });

  it('says no for a user notification, which no durable category describes', () => {
    // Normally allowed outright like `a2a.message`, so this card exists only
    // where a rule made one — and an "Always allow" there would mint a
    // `folder_access` row claiming consent about files nobody gave.
    expect(standingGrantExpressible('notify.user')).toBe(false);
    // L7-5: an agent renaming itself is never remembered.
    expect(standingGrantExpressible('agent.configure')).toBe(false);
    expect(chatScopedGrantExpressible('agent.configure')).toBe(false);
    expect(standingGrantExpressible('agent.configure.persona')).toBe(false);
    expect(chatScopedGrantExpressible('agent.configure.persona')).toBe(false);
  });

  it('names exactly the keys the grant vocabulary cannot express', () => {
    // A further non-grantable tool adds itself HERE, once — a renderer that
    // hardcoded `shell.run` would be wrong again the day that lands.
    expect([...NON_GRANTABLE_PERMISSION_KEYS]).toEqual([
      'shell.run',
      'code.run',
      'code.publish',
      'web.fetch',
      'a2a.message',
      'media.generate',
      'media.music',
      'media.edit',
      'capability.trigger',
      'runtime.delegate',
      'task.status',
      'task.message',
      'task.stop',
      'user.ask',
      'schedule.create',
      'schedule.delete',
      'schedule.list',
      'schedule.set_enabled',
      'schedule.update',
      'notify.user',
      'skill.read',
      'skill.stage',
      'artifact.read',
      'agent.configure',
      'agent.configure.persona',
    ]);
  });
});

describe('chatScopedGrantExpressible', () => {
  it('allows exactly the existing filesystem grant vocabulary', () => {
    expect([...CHAT_SCOPED_GRANT_PERMISSION_KEYS]).toEqual([
      'fs.read',
      'fs.write',
      'fs.edit',
      'fs.overwrite',
    ]);
    for (const key of CHAT_SCOPED_GRANT_PERMISSION_KEYS) {
      expect(chatScopedGrantExpressible(key), key).toBe(true);
    }
  });

  it.each([
    undefined,
    null,
    'capability.execute',
    'capability.search',
    'shell.run',
    'web.fetch',
    'media.generate',
    'a2a.message',
    'capability.trigger',
    'notify.user',
  ])('fails closed for unsupported key %s', (key) => {
    expect(chatScopedGrantExpressible(key)).toBe(false);
  });
});

it('allows remembering pictures per bot while other paid media stay per call', () => {
  expect(standingGrantExpressible('media.image')).toBe(true);
  expect(chatScopedGrantExpressible('media.image')).toBe(false);
  expect(standingGrantExpressible('media.generate')).toBe(false);
  expect(standingGrantExpressible('media.music')).toBe(false);
});
