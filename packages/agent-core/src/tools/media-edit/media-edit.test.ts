import { describe, expect, it, vi } from 'vitest';
import { compileRulesetForAgent } from '../../permissions/compile-ruleset.js';
import { evaluatePermission } from '../../permissions/evaluate-permission.js';
import { getGatedToolMetadata } from '../tool-metadata.js';
import { buildMediaEditingTools, type MediaEditingPort, mediaEditRequestSchema } from './index.js';

describe('local media edit tools', () => {
  it('allows local editing by default while paid generation asks, and honors explicit denies', () => {
    const ruleset = compileRulesetForAgent({
      agentId: 'bot',
      posture: 'ask-before-changes',
      permissionTier: 'default',
      agentKeys: [],
      folderGrants: [],
      approvalGrants: [],
      hardlineWritePatterns: [],
    });
    expect(
      evaluatePermission({ permission: 'media.edit', target: 'media:local' }, ruleset).effect
    ).toBe('allow');
    expect(
      evaluatePermission({ permission: 'media.generate', target: 'media:image-gen' }, ruleset)
        .effect
    ).toBe('ask');
    const denied = {
      ...ruleset,
      layers: [
        ...ruleset.layers,
        {
          layer: 'session' as const,
          rules: [
            { id: 'deny-local', permission: 'media.edit', pattern: '**', action: 'deny' as const },
          ],
        },
      ],
    };
    expect(
      evaluatePermission({ permission: 'media.edit', target: 'media:local' }, denied).effect
    ).toBe('deny');
  });
  it('registers every local tool with low-risk permission metadata and passes cancellation', async () => {
    const edit = vi.fn(async () => ({
      ok: false as const,
      reason: 'cancelled' as const,
      detail: 'Stopped.',
    }));
    const tools = buildMediaEditingTools({ edit, list: async () => [] });
    expect(Object.keys(tools)).toEqual([
      'add_audio_to_video',
      'trim_media',
      'join_media',
      'images_to_video',
      'list_media',
    ]);
    for (const tool of Object.values(tools))
      expect(getGatedToolMetadata(tool)).toMatchObject({
        permissionKey: 'media.edit',
        targetKind: 'capability',
        riskProfile: 'low',
      });
    const controller = new AbortController();
    controller.abort();
    const calls = [
      ['trim_media', { artifactId: 'a', startSeconds: 0, durationSeconds: 1 }],
      ['add_audio_to_video', { videoArtifactId: 'v', audioArtifactId: 'a' }],
      ['join_media', { artifactIds: ['a', 'b'] }],
      ['images_to_video', { imageArtifactIds: ['i'], audioArtifactId: 'a' }],
    ] as const;
    for (const [name, input] of calls) {
      await tools[name]?.execute?.(input, {
        toolCallId: name,
        messages: [],
        context: undefined,
        abortSignal: controller.signal,
      });
      expect(edit).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: name }),
        expect.objectContaining({ abortSignal: controller.signal, toolCallId: name })
      );
    }
  });
  it('rejects paths, arbitrary command arguments, nonfinite times and mixed operations', () => {
    expect(
      mediaEditRequestSchema.safeParse({
        operation: 'trim_media',
        artifactId: 'a',
        startSeconds: 0,
        durationSeconds: Infinity,
      }).success
    ).toBe(false);
    expect(
      mediaEditRequestSchema.safeParse({
        operation: 'trim_media',
        path: '/private/file',
        startSeconds: 0,
        durationSeconds: 1,
      }).success
    ).toBe(false);
    expect(
      mediaEditRequestSchema.safeParse({
        operation: 'trim_media',
        artifactId: 'a',
        args: ['-i', 'http://example.test'],
        startSeconds: 0,
        durationSeconds: 1,
      }).success
    ).toBe(false);
  });
  it('propagates a failed media listing instead of returning an empty list', async () => {
    const port: MediaEditingPort = {
      edit: vi.fn(),
      list: async () => {
        throw new Error('read failed');
      },
    };
    await expect(
      buildMediaEditingTools(port).list_media?.execute?.(
        {},
        { toolCallId: 'list', messages: [], context: undefined }
      )
    ).rejects.toThrow('read failed');
  });
});
