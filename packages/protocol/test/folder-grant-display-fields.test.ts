import { describe, expect, it } from 'vitest';
import { channelMap, effectiveAccessProjectionSchema, folderGrantSchema } from '../src/index.js';

/**
 * FOOTPRINT-HOVER-4: a folder grant, and the folder scope of the effective
 * access read model, may carry the display form of their path
 * (`~/Documents`) and its name, so the folder access list, the Log's "Allowed
 * by" line and the Overview's chips never need the raw path to paint.
 */

const grant = {
  id: 'grant-bookings',
  agentId: 'cafe',
  path: '/home/priya/Documents',
  read: true,
  write: true,
  grantedAt: '2026-10-01T09:00:00.000Z',
};

const folderEntry = {
  family: 'fs.write',
  scope: {
    kind: 'folder' as const,
    id: 'grant-bookings',
    label: '/home/priya/Documents',
    target: '/home/priya/Documents/(any file)',
  },
  effect: 'allow' as const,
  source: { kind: 'policy' as const, layer: 'card' as const, ruleId: 'rule-1' },
};

describe('a folder grant’s display form', () => {
  it('rides the access read model and the grant answer, and stays optional', () => {
    expect(folderGrantSchema.parse(grant)).not.toHaveProperty('pathDisplay');
    const shown = { ...grant, pathDisplay: '~/Documents', labelDisplay: 'Documents' };
    const access = channelMap.permissions.getEffectiveAccess.response.parse({
      apps: [],
      machine: { folders: [shown], posture: 'ask-before-changes' },
    });
    expect(access.machine.folders[0]?.pathDisplay).toBe('~/Documents');
    const answered = channelMap.permissions.setFolderGrant.response.parse({
      ok: true,
      value: { grant: shown },
    });
    expect(answered.ok && answered.value.grant.labelDisplay).toBe('Documents');
  });

  it('is never empty', () => {
    expect(folderGrantSchema.safeParse({ ...grant, pathDisplay: '' }).success).toBe(false);
    expect(folderGrantSchema.safeParse({ ...grant, labelDisplay: '' }).success).toBe(false);
  });
});

describe('a folder scope’s display form', () => {
  const projection = (scope: Record<string, unknown>) => ({
    agentId: 'cafe',
    entries: [{ ...folderEntry, scope: { ...folderEntry.scope, ...scope } }],
    omittedScopes: 0,
  });

  it('rides the effective access projection, and stays optional', () => {
    expect(
      effectiveAccessProjectionSchema.parse(projection({})).entries[0]?.scope
    ).not.toHaveProperty('pathDisplay');
    const parsed = effectiveAccessProjectionSchema.parse(
      projection({ pathDisplay: '~/Documents', labelDisplay: 'Documents' })
    );
    expect(parsed.entries[0]?.scope.pathDisplay).toBe('~/Documents');
    expect(parsed.entries[0]?.scope.labelDisplay).toBe('Documents');
  });

  it('is never empty', () => {
    expect(effectiveAccessProjectionSchema.safeParse(projection({ pathDisplay: '' })).success).toBe(
      false
    );
  });
});
