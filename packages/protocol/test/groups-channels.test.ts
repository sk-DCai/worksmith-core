import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  ChannelRequest,
  GroupIdentityRequest,
  GroupMemberRequest,
  RenameGroupRequest,
} from '../src/index.js';
import { channelMap } from '../src/ipc/channel-map.js';

const pair = { groupId: 'room', agentId: 'bot' };
describe('room mutation protocol', () => {
  it.each([
    'addMember',
    'removeMember',
    'setLead',
  ] as const)('bounds and closes %s identity requests', (method) => {
    const schema = channelMap.groups[method].request;
    expect(schema.parse(pair)).toEqual(pair);
    expect(schema.safeParse({ ...pair, agentId: '' }).success).toBe(false);
    expect(schema.safeParse({ ...pair, agentId: 'x'.repeat(10000) }).success).toBe(false);
    expect(schema.safeParse({ ...pair, extra: true }).success).toBe(false);
  });
  it.each(['delete', 'restore'] as const)('closes %s identity requests', (method) => {
    expect(channelMap.groups[method].request.parse({ groupId: 'room' })).toEqual({
      groupId: 'room',
    });
    expect(channelMap.groups[method].request.safeParse(pair).success).toBe(false);
  });
  it.each([
    '',
    'a\nb',
    'a\rb',
    'x'.repeat(61),
  ])('uses create name validation for rename %j', (name) => {
    expect(channelMap.groups.rename.request.safeParse({ groupId: 'room', name }).success).toBe(
      false
    );
    expect(
      channelMap.groups.create.request.safeParse({ name, leadAgentId: 'bot', memberIds: [] })
        .success
    ).toBe(false);
  });
  it.each([
    'addMember',
    'removeMember',
    'setLead',
    'rename',
    'delete',
    'restore',
  ] as const)('returns an AgentGroupSummary for %s', (method) => {
    const result = {
      ok: true,
      value: {
        group: {
          id: 'room',
          name: 'Room',
          leadAgentId: 'bot',
          memberIds: ['bot'],
          createdAt: '2026-10-15T09:00:00.000Z',
          archivedAt: '2026-10-15T09:00:00.000Z',
          lastLine: null,
          lastActivityAt: null,
        },
      },
    };
    expect(channelMap.groups[method].response.parse(result)).toEqual(result);
    expect(
      channelMap.groups[method].response.safeParse({
        ok: true,
        value: { group: { ...result.value.group, memberIds: [] } },
      }).success
    ).toBe(false);
  });
});

it('exports the renderer request types from the same channel schemas', () => {
  expectTypeOf<
    ChannelRequest<typeof channelMap.groups.addMember>
  >().toEqualTypeOf<GroupMemberRequest>();
  expectTypeOf<
    ChannelRequest<typeof channelMap.groups.removeMember>
  >().toEqualTypeOf<GroupMemberRequest>();
  expectTypeOf<
    ChannelRequest<typeof channelMap.groups.setLead>
  >().toEqualTypeOf<GroupMemberRequest>();
  expectTypeOf<
    ChannelRequest<typeof channelMap.groups.rename>
  >().toEqualTypeOf<RenameGroupRequest>();
  expectTypeOf<
    ChannelRequest<typeof channelMap.groups.delete>
  >().toEqualTypeOf<GroupIdentityRequest>();
});
