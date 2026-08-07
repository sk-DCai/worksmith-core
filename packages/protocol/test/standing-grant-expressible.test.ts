import { describe, expect, it } from 'vitest';
import { NON_GRANTABLE_PERMISSION_KEYS, standingGrantExpressible } from '../src/index.js';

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

  it('names exactly the keys the grant vocabulary cannot express', () => {
    // A second non-grantable tool adds itself HERE, once — a renderer that
    // hardcoded `shell.run` would be wrong again the day that lands.
    expect([...NON_GRANTABLE_PERMISSION_KEYS]).toEqual(['shell.run']);
  });
});
