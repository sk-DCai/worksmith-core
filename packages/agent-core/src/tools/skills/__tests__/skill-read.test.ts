import { createHash } from 'node:crypto';
import type { LoadedSkillContext } from '@worksmith/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillCataloguePort, SkillCatalogueScope } from '../catalogue-port.js';
import { readAttachedSkill } from '../skill-read.js';
import { releaseSkillRunBudget, reserveSkillReadCharacters } from '../skill-run-budget.js';

const skill: LoadedSkillContext['skills'][number] = {
  id: 'worksmith:planning',
  version: '1.0.0',
  contentHash: `sha256:${'a'.repeat(64)}`,
  body: 'Break the requested work into concrete steps.',
};
const scope: SkillCatalogueScope = {
  agentId: 'agent-a',
  runId: 'runtime-skill-read-test',
  inventory: { tools: ['fs.read'], capabilities: ['fs.read'] },
};
afterEach(() => releaseSkillRunBudget(scope.runId ?? ''));

function fixture() {
  const readAttached = vi.fn<SkillCataloguePort['readAttached']>();
  readAttached.mockResolvedValue({ status: 'available', skill });
  const catalogue: SkillCataloguePort = {
    listAttached: vi.fn(async () => []),
    readAttached,
  };
  return { catalogue, readAttached };
}

describe('attached skill read boundary', () => {
  it('charges reference text and a later body read to one on-demand lane', async () => {
    const { catalogue, readAttached } = fixture();
    const bytes = new TextEncoder().encode('x'.repeat(6001));
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const readAttachedFile = vi.fn().mockResolvedValue({
      status: 'available',
      file: {
        path: 'references/long.md',
        bytes,
        size: bytes.length,
        sha256,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    const attached = Object.assign(catalogue, { readAttachedFile });
    expect(
      await readAttachedSkill(attached, scope, { name: skill.id, path: 'references/long.md' })
    ).toMatchObject({ ok: true, file: { text: 'x'.repeat(6001) } });
    readAttached.mockResolvedValue({
      status: 'available',
      skill: { ...skill, body: 'y'.repeat(5000) },
    });
    expect(await readAttachedSkill(attached, scope, { name: skill.id })).toMatchObject({
      ok: true,
      skill: { body: 'y'.repeat(5000) },
    });
    expect(reserveSkillReadCharacters(scope, 0)).toMatchObject({
      budget: 64000,
      loadedThisTurn: 11001,
    });
  });

  it('returns a verified manifest-relative reference as text without putting it in the prompt', async () => {
    const { catalogue, readAttached } = fixture();
    const bytes = new TextEncoder().encode('First inspect the source file.');
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const readAttachedFile = vi.fn().mockResolvedValue({
      status: 'available',
      file: {
        path: 'references/checklist.md',
        bytes,
        size: bytes.length,
        sha256,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    const result = await readAttachedSkill(Object.assign(catalogue, { readAttachedFile }), scope, {
      name: skill.id,
      path: 'references/checklist.md',
    });
    expect(result).toEqual({
      ok: true,
      file: {
        skill: skill.id,
        path: 'references/checklist.md',
        kind: 'text',
        text: 'First inspect the source file.',
        size: bytes.length,
        sha256,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    expect(readAttachedFile).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      name: skill.id,
      path: 'references/checklist.md',
    });
    expect(readAttached).not.toHaveBeenCalled();
  });

  it.each([
    '../private',
    '/private/file',
    'references/../private',
    'references//file',
    'references\\file',
  ])('rejects unsafe path %s before consulting the catalogue', async (path) => {
    const { catalogue, readAttached } = fixture();
    const readAttachedFile = vi.fn();
    expect(
      await readAttachedSkill(Object.assign(catalogue, { readAttachedFile }), scope, {
        name: skill.id,
        path,
      })
    ).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(readAttachedFile).not.toHaveBeenCalled();
    expect(readAttached).not.toHaveBeenCalled();
  });

  it('returns only metadata for a verified binary asset', async () => {
    const { catalogue } = fixture();
    const bytes = Uint8Array.from([0, 1, 2]);
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const readAttachedFile = vi.fn().mockResolvedValue({
      status: 'available',
      file: {
        path: 'assets/icon.bin',
        bytes,
        size: bytes.length,
        sha256,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    expect(
      await readAttachedSkill(Object.assign(catalogue, { readAttachedFile }), scope, {
        name: skill.id,
        path: 'assets/icon.bin',
      })
    ).toEqual({
      ok: true,
      file: {
        skill: skill.id,
        path: 'assets/icon.bin',
        kind: 'binary',
        size: bytes.length,
        sha256,
        folderHash: `sha256:${'b'.repeat(64)}`,
      },
    });
  });

  it('accepts a canonical pack id before consulting the catalogue', async () => {
    const { catalogue, readAttached } = fixture();
    readAttached.mockResolvedValue({
      status: 'available',
      skill: { ...skill, id: 'pack:pdf-processing' },
    });
    expect(
      await readAttachedSkill(catalogue, scope, { name: 'pack:pdf-processing' })
    ).toMatchObject({
      ok: true,
      skill: { id: 'pack:pdf-processing' },
    });
  });
  it('passes the trusted agent scope and returns the complete admitted body', async () => {
    const { catalogue, readAttached } = fixture();
    expect(await readAttachedSkill(catalogue, scope, { name: skill.id })).toEqual({
      ok: true,
      skill,
    });
    expect(readAttached).toHaveBeenCalledExactlyOnceWith({ ...scope, name: skill.id });
    expect(catalogue.listAttached).not.toHaveBeenCalled();
  });

  it.each([
    { name: '/private/other/SKILL.md' },
    { name: '../planning' },
    { name: 'worksmith:planning', agentId: 'agent-b' },
    { name: 'worksmith:planning', path: '/private/other/SKILL.md' },
    { name: 'worksmith:planning', inventory: { tools: ['shell.run'] } },
    { name: `worksmith:${'a'.repeat(129)}` },
    { name: '' },
    null,
  ])('refuses model-selected paths or authority fields before reaching the catalogue: %j', async (input) => {
    const { catalogue, readAttached } = fixture();
    expect(await readAttachedSkill(catalogue, scope, input)).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    expect(readAttached).not.toHaveBeenCalled();
  });

  it('consults live catalogue admission again after an earlier successful read', async () => {
    const { catalogue, readAttached } = fixture();
    expect(await readAttachedSkill(catalogue, scope, { name: skill.id })).toMatchObject({
      ok: true,
    });
    readAttached.mockResolvedValue({ status: 'unavailable' });
    expect(await readAttachedSkill(catalogue, scope, { name: skill.id })).toMatchObject({
      ok: false,
    });
    expect(readAttached).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'different identity', response: { ...skill, id: 'worksmith:other' } },
    { label: 'empty body', response: { ...skill, body: '' } },
    { label: 'oversized body', response: { ...skill, body: 'x'.repeat(6001) } },
    { label: 'invalid version', response: { ...skill, version: 'unversioned' } },
    { label: 'invalid hash', response: { ...skill, contentHash: 'not-a-content-hash' } },
  ])('refuses a catalogue response with $label', async ({ response }) => {
    const { catalogue, readAttached } = fixture();
    readAttached.mockResolvedValue({ status: 'available', skill: response });
    expect(await readAttachedSkill(catalogue, scope, { name: skill.id })).toMatchObject({
      ok: false,
    });
  });

  it('does not expose catalogue failures or their filesystem details', async () => {
    const { catalogue, readAttached } = fixture();
    readAttached.mockRejectedValue(new Error('read failed at /private/catalogue/secret'));
    const result = await readAttachedSkill(catalogue, scope, { name: skill.id });
    // TOOL-ERRORS-1: a failed read is `read_failed`; the name was right.
    expect(result).toMatchObject({ ok: false, reason: 'read_failed' });
    expect(JSON.stringify(result)).not.toContain('/private');
  });

  // TOOL-ERRORS-1: both used to say "Use an exact name from the attached skill
  // index", which sent the model after a name that was already right.
  it('says a listed file that would not read is worth one more try, not a wrong name', async () => {
    const { catalogue } = fixture();
    const readAttachedFile = vi.fn().mockResolvedValue({ status: 'unreadable' });
    const result = await readAttachedSkill(Object.assign(catalogue, { readAttachedFile }), scope, {
      name: skill.id,
      path: 'references/checklist.md',
    });
    expect(result).toMatchObject({ ok: false, reason: 'read_failed' });
    expect(JSON.stringify(result)).toContain('Try once more');
  });

  it('says an unlisted path is checked against the manifest', async () => {
    const { catalogue } = fixture();
    const readAttachedFile = vi.fn().mockResolvedValue({ status: 'unavailable' });
    const result = await readAttachedSkill(Object.assign(catalogue, { readAttachedFile }), scope, {
      name: skill.id,
      path: 'references/missing.md',
    });
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(JSON.stringify(result)).toContain("a path from that skill's manifest");
  });
});
