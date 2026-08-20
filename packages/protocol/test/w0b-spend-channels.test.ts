import { describe, expect, it } from 'vitest';
import {
  channelMap,
  DEFAULT_MEMORY_PROVENANCE_KIND,
  EFFECTIVE_ACCESS_MAX_ENTRIES,
  effectiveAccessProjectionSchema,
  leastTrustedProvenance,
  MEMORY_PROVENANCE_KINDS,
  memoryProvenanceKindSchema,
  provenanceRequiresFencing,
  spendStatusSchema,
  WORKSPACE_SUSPENSION_REASONS,
  workspaceSuspensionsSchema,
} from '../src/index.js';

/**
 * The W0b safety-layer contracts (plan §3.2-1 as amended by §10.2, §7 W0b).
 */

describe('the workspace namespace', () => {
  it('declares exactly the five channels the safety layer needs', () => {
    expect(Object.keys(channelMap.workspace).sort()).toEqual([
      'getSettings',
      'getSpendStatus',
      'listSuspensions',
      'patchSettings',
      'setSuspension',
    ]);
  });

  it('carries no writable spend total — a total the renderer could set is not a ceiling', () => {
    expect(Object.keys(channelMap.workspace)).not.toContain('setSpendStatus');
    expect(channelMap.workspace.getSpendStatus.request.safeParse({ status: {} }).success).toBe(
      false
    );
  });

  it('writes one suspension reason at a time, never a whole set', () => {
    const channel = channelMap.workspace.setSuspension;

    expect(channel.request.safeParse({ reason: 'spend_cap', engaged: true }).success).toBe(true);
    // A whole-set write is how clearing a manual stop silently clears a cap.
    expect(channel.request.safeParse({ reasons: [], engaged: false }).success).toBe(false);
    expect(channel.request.safeParse({ reason: 'made_up', engaged: true }).success).toBe(false);
  });

  it('guards a settings patch with the version the caller read', () => {
    const channel = channelMap.workspace.patchSettings;

    expect(channel.request.safeParse({ patch: { estop: true }, expectedVersion: 3 }).success).toBe(
      true
    );
    expect(channel.request.safeParse({ patch: { estop: true } }).success).toBe(false);
  });
});

describe('permissions.effectiveAccess', () => {
  it('exists beside the W3 surface read rather than replacing it', () => {
    expect(channelMap.permissions.effectiveAccess.kind).toBe('invoke');
    expect(channelMap.permissions.getEffectiveAccess.kind).toBe('invoke');
  });

  it('carries the agent-core projection: an effect AND the source that decided it', () => {
    // The stub's empty object is gone — the projection landed (§7 W0b
    // effective-access). A row without its deciding source would be a security
    // surface that can show an answer and not say why, which is the divergence
    // §4.4 exists to close.
    expect(effectiveAccessProjectionSchema.safeParse({}).success).toBe(false);
    expect(
      effectiveAccessProjectionSchema.safeParse({
        agentId: 'assistant',
        entries: [],
        omittedScopes: 0,
      }).success
    ).toBe(true);
    const row = {
      family: 'fs.write',
      scope: {
        kind: 'folder',
        id: 'grant-1',
        label: '/home/tester/Design',
        target: '/home/tester/Design/(any file)',
      },
      effect: 'allow',
      source: { kind: 'policy', layer: 'card', ruleId: 'card#1' },
    };
    expect(
      effectiveAccessProjectionSchema.safeParse({
        agentId: 'assistant',
        entries: [row],
        omittedScopes: 0,
      }).success
    ).toBe(true);
    // A row that names an effect but no source is refused at the boundary.
    expect(
      effectiveAccessProjectionSchema.safeParse({
        agentId: 'assistant',
        entries: [{ ...row, source: undefined }],
        omittedScopes: 0,
      }).success
    ).toBe(false);
  });

  it('bounds the projection so a large catalog cannot silently drop rows', () => {
    const row = {
      family: 'capability.execute',
      scope: { kind: 'capability', id: 'T', label: 'T', target: 'capability:composio/T' },
      effect: 'ask',
      source: { kind: 'rule', layer: 'defaults', ruleId: 'defaults#3' },
    };
    const overflowing = Array.from({ length: EFFECTIVE_ACCESS_MAX_ENTRIES + 1 }, () => row);

    expect(
      effectiveAccessProjectionSchema.safeParse({
        agentId: 'assistant',
        entries: overflowing,
        omittedScopes: 0,
      }).success
    ).toBe(false);
    // Truncation is REPORTED, never implied by a short list.
    expect(
      effectiveAccessProjectionSchema.safeParse({
        agentId: 'assistant',
        entries: [row],
        omittedScopes: -1,
      }).success
    ).toBe(false);
  });
});

describe('the suspension reason set', () => {
  it('admits exactly the two reasons, and both at once', () => {
    expect([...WORKSPACE_SUSPENSION_REASONS]).toEqual(['estop_manual', 'spend_cap']);
    expect(
      workspaceSuspensionsSchema.safeParse({
        suspended: true,
        reasons: [
          { reason: 'estop_manual', createdAt: '2026-08-20T09:00:00.000Z' },
          { reason: 'spend_cap', createdAt: '2026-08-20T09:30:00.000Z' },
        ],
      }).success
    ).toBe(true);
  });

  it('refuses a state that claims to be running while a reason is engaged', () => {
    expect(
      workspaceSuspensionsSchema.safeParse({
        suspended: false,
        reasons: [{ reason: 'spend_cap', createdAt: '2026-08-20T09:00:00.000Z' }],
      }).success
    ).toBe(false);
    expect(workspaceSuspensionsSchema.safeParse({ suspended: true, reasons: [] }).success).toBe(
      false
    );
  });
});

describe('the spend status read model', () => {
  const base = {
    ceiling: { windowHours: 24, softMicrocents: 600, hardMicrocents: 1_000 },
    windowHours: 24,
    windowMicrocents: 700,
    reservedMicrocents: 300,
    committedMicrocents: 400,
    unknownMicrocents: 0,
    level: 'soft',
    suspended: false,
    suspensionReasons: [],
  } as const;

  it('accepts the projection the ledger produces', () => {
    expect(spendStatusSchema.safeParse(base).success).toBe(true);
    expect(spendStatusSchema.safeParse({ ...base, ceiling: null, level: 'ok' }).success).toBe(true);
  });

  it('refuses a duplicated suspension reason — it is a set', () => {
    expect(
      spendStatusSchema.safeParse({
        ...base,
        suspended: true,
        suspensionReasons: ['spend_cap', 'spend_cap'],
      }).success
    ).toBe(false);
  });

  it('refuses a negative or fractional liability', () => {
    expect(spendStatusSchema.safeParse({ ...base, windowMicrocents: -1 }).success).toBe(false);
    expect(spendStatusSchema.safeParse({ ...base, windowMicrocents: 1.5 }).success).toBe(false);
  });
});

describe('the memory provenance discriminator', () => {
  it('names the author, in descending trust', () => {
    expect([...MEMORY_PROVENANCE_KINDS]).toEqual(['taught', 'derived', 'external']);
    expect(memoryProvenanceKindSchema.safeParse('tool_call').success).toBe(false);
  });

  it('fences everything the user did not say', () => {
    expect(provenanceRequiresFencing('taught')).toBe(false);
    expect(provenanceRequiresFencing('derived')).toBe(true);
    expect(provenanceRequiresFencing('external')).toBe(true);
  });

  it('backfills to the fencing value, because an unlabelled row cannot prove it was taught', () => {
    expect(DEFAULT_MEMORY_PROVENANCE_KIND).toBe('derived');
    expect(provenanceRequiresFencing(DEFAULT_MEMORY_PROVENANCE_KIND)).toBe(true);
  });

  it('is monotonic — a summary cannot launder an external claim into a taught one', () => {
    expect(leastTrustedProvenance(['taught', 'taught'])).toBe('taught');
    expect(leastTrustedProvenance(['taught', 'derived'])).toBe('derived');
    expect(leastTrustedProvenance(['taught', 'external'])).toBe('external');
    expect(leastTrustedProvenance(['derived', 'external', 'taught'])).toBe('external');
    // Something derived from nothing is not a claim to trust.
    expect(leastTrustedProvenance([])).toBe('external');
  });
});
