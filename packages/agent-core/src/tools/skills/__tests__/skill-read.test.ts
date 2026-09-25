import type { LoadedSkillContext } from '@worksmith/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { SkillCataloguePort, SkillCatalogueScope } from '../catalogue-port.js';
import { readAttachedSkill } from '../skill-read.js';

const skill: LoadedSkillContext['skills'][number] = {
  id: 'worksmith:planning',
  version: '1.0.0',
  contentHash: `sha256:${'a'.repeat(64)}`,
  body: 'Break the requested work into concrete steps.',
};
const scope: SkillCatalogueScope = {
  agentId: 'agent-a',
  inventory: { tools: ['fs.read'], capabilities: ['fs.read'] },
};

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
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(JSON.stringify(result)).not.toContain('/private');
  });
});
