import { expect, expectTypeOf, it } from 'vitest';
import type { ChannelRequestInput, ChannelResponse, FolderGrant } from '../src/index.js';
import { channelMap } from '../src/index.js';
import { folderAccessChannels } from '../src/ipc/folder-access-channels.js';

it('preserves concrete folder channel schemas and discriminated input/output types', () => {
  expectTypeOf(channelMap.permissions.chooseFolder).toEqualTypeOf(
    folderAccessChannels.chooseFolder
  );
  expectTypeOf<ChannelRequestInput<typeof channelMap.permissions.chooseFolder>>().toEqualTypeOf<{
    agentId: string;
    mode: 'read' | 'read_write';
  }>();
  type Response = ChannelResponse<typeof channelMap.permissions.chooseFolder>;
  expectTypeOf<Extract<Response, { ok: true }>['value']>().toEqualTypeOf<
    { cancelled: true } | { cancelled: false; grant: FolderGrant }
  >();
  expect(channelMap.permissions.chooseFolder).toBe(folderAccessChannels.chooseFolder);
});

it('retains strict request and cancellation-response validation', () => {
  const channel = channelMap.permissions.chooseFolder;
  expect(channel.request.safeParse({ agentId: 'assistant', mode: 'read' }).success).toBe(true);
  expect(
    channel.request.safeParse({ agentId: 'assistant', mode: 'read', path: '/injected' }).success
  ).toBe(false);
  expect(channel.response.safeParse({ ok: true, value: { cancelled: true } }).success).toBe(true);
  expect(channel.response.safeParse({ ok: true, value: { cancelled: false } }).success).toBe(false);
});
