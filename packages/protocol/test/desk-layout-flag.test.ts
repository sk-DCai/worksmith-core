/**
 * The desk layout rollback switch (plan §7 W2 Rollback).
 *
 * The one property that matters is which side the DEFAULT sits on: a typo, an
 * empty value or an unset variable must all land on the SHIPPED layout, and only
 * a deliberate spelling reaches the shell that is being kept alive for one
 * release. The transcript flag's suite next door pins the opposite convention
 * for the opposite reason, and the two are easy to confuse — so both are stated
 * as tests rather than left to the prose.
 */

import { describe, expect, it } from 'vitest';
import {
  DESK_LAYOUT_DEFAULT,
  DESK_LAYOUT_ENV,
  DESK_LAYOUT_QUERY_PARAM,
  deskLayoutFromEnvironment,
  deskLayoutFromSearch,
  deskLayoutFromValue,
  deskLayoutSearchValue,
} from '../src/ipc/desk-layout-flag.js';

describe('deskLayoutFromValue', () => {
  it('ships the three-column design by default', () => {
    expect(DESK_LAYOUT_DEFAULT).toBe('three-column');
    expect(deskLayoutFromValue(undefined)).toBe('three-column');
    expect(deskLayoutFromValue('')).toBe('three-column');
    expect(deskLayoutFromValue('   ')).toBe('three-column');
  });

  it('rolls back only on a spelling that means it', () => {
    for (const token of ['four-column', 'FOUR-COLUMN', ' four ', '4', 'legacy', 'rollback']) {
      expect(deskLayoutFromValue(token)).toBe('four-column');
    }
  });

  it('names the shipped layout explicitly too, so it is not a typo away', () => {
    for (const token of ['three-column', 'three', '3', 'design', 'new']) {
      expect(deskLayoutFromValue(token)).toBe('three-column');
    }
  });

  /**
   * FAILING TO THE DEFAULT is the opposite of the transcript flag's fail-closed,
   * and deliberately so: there, "off" is the safe answer; here, the safe answer
   * is the layout the product actually ships.
   */
  it('lands a typo on the shipped layout, never on the rollback', () => {
    for (const token of ['fourcolumn', 'columns', 'yes', 'true', 'old-shell']) {
      expect(deskLayoutFromValue(token)).toBe('three-column');
    }
  });
});

describe('the two host bindings', () => {
  it('reads the environment main resolves it from', () => {
    expect(deskLayoutFromEnvironment({})).toBe('three-column');
    expect(deskLayoutFromEnvironment({ [DESK_LAYOUT_ENV]: 'four-column' })).toBe('four-column');
  });

  it('stamps NOTHING for the default, so an absent parameter is the design', () => {
    expect(deskLayoutSearchValue('three-column')).toBe('');
    expect(deskLayoutSearchValue('four-column')).toBe('four-column');
    expect(deskLayoutFromSearch('')).toBe('three-column');
    expect(deskLayoutFromSearch('?vibrancy=1')).toBe('three-column');
  });

  it('round-trips the rollback from environment to renderer', () => {
    const stamped = deskLayoutSearchValue(
      deskLayoutFromEnvironment({ [DESK_LAYOUT_ENV]: 'four-column' })
    );
    expect(deskLayoutFromSearch(`?${DESK_LAYOUT_QUERY_PARAM}=${stamped}`)).toBe('four-column');
  });

  it('is not confused by the other flags travelling on the same query', () => {
    expect(deskLayoutFromSearch(`?vibrancy=1&transcriptReadModel=renderers,room-preview`)).toBe(
      'three-column'
    );
    expect(
      deskLayoutFromSearch(
        `?vibrancy=1&transcriptReadModel=renderers&${DESK_LAYOUT_QUERY_PARAM}=four-column`
      )
    ).toBe('four-column');
  });
});
