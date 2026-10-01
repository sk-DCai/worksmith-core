import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import type { SkillCataloguePort } from '../catalogue-port.js';
import { buildSkillStageTools } from '../skill-stage-tools.js';

const name = 'worksmith:planning';
const path = 'scripts/prepare.py';
const bytes = new TextEncoder().encode('print("ready")\n');
const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const folderHash = `sha256:${'b'.repeat(64)}`;
const readAttachedFile = vi.fn(async () => ({
  status: 'available' as const,
  file: { path, bytes, size: bytes.length, sha256, folderHash },
}));
const catalogue: SkillCataloguePort = {
  listAttached: async () => [],
  readAttached: async () => ({ status: 'unavailable' }),
  readAttachedFile,
};
const stage = vi.fn(async () => ({
  scratchPath: 'skills/planning/scripts/prepare.py',
}));
const scope = () => ({ agentId: 'agent-1', inventory: { tools: [], capabilities: [] } });
const tools = buildSkillStageTools({ catalogue, scope, stage });
const tool = tools['skill.stage'];
const execute = async (input: unknown) => {
  if (!tool?.execute) throw new Error('Missing skill.stage');
  return tool.execute(input, { toolCallId: 'call-1', messages: [], context: {} });
};

describe('skill.stage tool', () => {
  it('has its own side-effecting permission and copies only a verified script', async () => {
    expect(Object.keys(tools)).toEqual(['skill.stage']);
    expect(getGatedToolMetadata(tool)).toMatchObject({
      permissionKey: 'skill.stage',
      targetKind: 'capability',
    });
    expect(await execute({ name, path })).toEqual({
      ok: true,
      scratchPath: 'skills/planning/scripts/prepare.py',
      sha256,
      folderHash,
    });
    expect(readAttachedFile).toHaveBeenCalledExactlyOnceWith({ ...scope(), name, path });
    expect(stage).toHaveBeenCalledExactlyOnceWith({ name, path, bytes, sha256 });
  });

  it.each([
    'references/guide.md',
    'scripts/../escape.py',
    '../scripts/prepare.py',
  ])('refuses a non-script or unsafe path %s before any read', async (unsafe) => {
    readAttachedFile.mockClear();
    stage.mockClear();
    expect(await execute({ name, path: unsafe })).toMatchObject({
      ok: false,
      reason: 'unavailable',
    });
    expect(readAttachedFile).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
  });

  it('refuses a file whose returned bytes do not match the manifest hash', async () => {
    readAttachedFile.mockResolvedValueOnce({
      status: 'available',
      file: {
        path,
        bytes: new TextEncoder().encode('tampered'),
        size: bytes.length,
        sha256,
        folderHash,
      },
    });
    stage.mockClear();
    // TOOL-ERRORS-1: a listed script that fails its check is `stage_failed`, not unlisted.
    expect(await execute({ name, path })).toMatchObject({ ok: false, reason: 'stage_failed' });
    expect(stage).not.toHaveBeenCalled();
  });

  // TOOL-ERRORS-1: a listed script that would not read used to share the
  // causeless "could not be staged" with an unlisted one.
  it('says a listed script that would not read is worth one more try', async () => {
    readAttachedFile.mockResolvedValueOnce({ status: 'unreadable' } as never);
    const result = await execute({ name, path });
    expect(result).toMatchObject({ ok: false, reason: 'stage_failed' });
    expect(JSON.stringify(result)).toContain('Try once more');
  });

  // CX-1143 CWN1: once the runner was asked to copy, a failure may come after
  // the bytes landed (a close that fails after the sync). "Nothing was copied,
  // try once more" was then untrue, and the retry hits the exclusive create.
  it.each([
    ['the runner refuses the copy', () => stage.mockRejectedValueOnce(new Error('close failed'))],
    [
      'the runner reports another scratch path',
      () => stage.mockResolvedValueOnce({ scratchPath: 'skills/other/scripts/prepare.py' }),
    ],
  ])('says staging could not be confirmed when %s', async (_name, arrange) => {
    arrange();
    const result = await execute({ name, path });
    expect(result).toEqual({
      ok: false,
      reason: 'stage_unconfirmed',
      note: 'Staging that script could not be confirmed: a copy may already be in scratch, possibly incomplete, and staging it again will be refused. Do not run it or stage it again; carry on without it, or tell the person if the task needs it.',
    });
  });

  it('still says a check that failed before any copy is worth one more try', async () => {
    readAttachedFile.mockRejectedValueOnce(new Error('catalogue busy'));
    stage.mockClear();
    const result = await execute({ name, path });
    expect(result).toMatchObject({ ok: false, reason: 'stage_failed' });
    expect(JSON.stringify(result)).toContain('nothing was copied. Try once more');
    expect(stage).not.toHaveBeenCalled();
  });
});
