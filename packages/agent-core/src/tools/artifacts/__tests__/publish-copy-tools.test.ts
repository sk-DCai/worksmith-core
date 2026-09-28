// `publish_copy` (L8-2b), the model-facing half: judged as a file write on its
// destination, with a card about a NEW file and a sentence for every refusal.

import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import {
  buildPublishCopyTools,
  PUBLISH_COPY_TOOL_NAME,
  type PublishCopyPort,
} from '../publish-copy-tools.js';

const calls: Parameters<PublishCopyPort['publish']>[0][] = [];
const tools = (result: Awaited<ReturnType<PublishCopyPort['publish']>>) =>
  buildPublishCopyTools({
    publish: async (input) => {
      calls.push(input);
      return result;
    },
  });

const input = { artifactId: 'artifact-1', version: 2, path: '/Users/a/Atlas/prices.csv' };

describe('publish_copy is a file write on its destination', () => {
  it('declares fs.write and never reclassifies to fs.overwrite', () => {
    const metadata = getGatedToolMetadata(
      tools({ ok: false, reason: 'not_saved' })[PUBLISH_COPY_TOOL_NAME]
    );
    expect(metadata?.permissionKey).toBe('fs.write');
    expect(metadata?.targetKind ?? 'filesystem').toBe('filesystem');
    const card = metadata?.summarize(input, { targetExists: true });
    expect(card?.permissionKey).toBeUndefined();
    expect(card?.question).toContain(
      'Save a copy of a file another agent handed over, as prices.csv'
    );
  });

  it('names the destination on the card as a new file’s card does, and is create-only', () => {
    const metadata = getGatedToolMetadata(
      buildPublishCopyTools(
        { publish: async () => ({ ok: false, reason: 'not_saved' }) },
        { homeDir: '/Users/a', grants: [{ path: '/Users/a/Atlas' }] }
      )[PUBLISH_COPY_TOOL_NAME]
    );
    expect(metadata?.newFileOnly).toBe(true);
    expect(metadata?.summarize(input).redactedArgs).toEqual({ path: '~/Atlas/prices.csv' });
  });

  it('passes the call id to the port and returns the saved file', async () => {
    calls.length = 0;
    const tool = tools({ ok: true, path: input.path, artifactId: 'copy-1', version: 1 })[
      PUBLISH_COPY_TOOL_NAME
    ] as unknown as { execute: (value: unknown, options: unknown) => Promise<unknown> };
    const result = await tool.execute(input, { toolCallId: 'call-7', messages: [] });
    expect(calls).toEqual([{ ...input, toolCallId: 'call-7' }]);
    expect(result).toEqual({
      ok: true,
      created: true,
      path: input.path,
      artifactId: 'copy-1',
      version: 1,
    });
  });

  it('says why a copy was refused', async () => {
    const tool = tools({ ok: false, reason: 'target_conflict' })[
      PUBLISH_COPY_TOOL_NAME
    ] as unknown as {
      execute: (value: unknown, options: unknown) => Promise<{ note: string }>;
    };
    const result = await tool.execute(input, { toolCallId: 'call-8', messages: [] });
    expect(result).toMatchObject({ ok: false, reason: 'target_conflict' });
    expect(result.note).toContain('never replaces it');
  });
});
