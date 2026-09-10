import { expect, expectTypeOf, it } from 'vitest';
import { type ChannelRequestInput, channelMap, providerDescriptorSchema } from '../src/index.js';
import { modelsChannels } from '../src/ipc/models-channels.js';

const managed = {
  providerId: 'worksmith-managed',
  modelId: 'anthropic/claude-sonnet-4.6',
  options: {},
  keyReference: null,
  runId: 'run-a',
  agentId: 'assistant',
  managedScope: {
    profileId: 'profile-a',
    accountId: 'account-a',
    fastModelId: 'anthropic/claude-haiku-4.5',
  },
};
it('distinguishes scoped managed funding from unchanged personal credential descriptors', () => {
  expect(providerDescriptorSchema.parse(managed)).toEqual(managed);
  expect(
    providerDescriptorSchema.safeParse({
      ...managed,
      keyReference: 'safe-storage:provider:customer',
    }).success
  ).toBe(false);
  const { managedScope: _, ...missing } = managed;
  expect(providerDescriptorSchema.safeParse(missing).success).toBe(false);
  expect(providerDescriptorSchema.safeParse({ ...managed, providerId: 'anthropic' }).success).toBe(
    false
  );
  expect(
    providerDescriptorSchema.safeParse({
      ...managed,
      options: { baseURL: 'https://other.example' },
    }).success
  ).toBe(false);
  expect(
    providerDescriptorSchema.parse({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      options: {},
      keyReference: 'safe-storage:provider:customer',
    }).keyReference
  ).toBe('safe-storage:provider:customer');
});
it('retains exact model channel identity and caller input across the named declaration boundary', () => {
  expectTypeOf(channelMap.models.setAgentPin).toEqualTypeOf(modelsChannels.setAgentPin);
  expectTypeOf<ChannelRequestInput<typeof channelMap.models.setAgentPin>>().toEqualTypeOf<
    ChannelRequestInput<typeof modelsChannels.setAgentPin>
  >();
  expect(channelMap.models.setAgentPin).toBe(modelsChannels.setAgentPin);
});

it('keeps managed selections out of personal credential setup', () => {
  const request = { providerId: 'worksmith-managed', accountLabel: 'Managed' };
  expect(channelMap.models.connectProvider.request.safeParse(request).success).toBe(false);
  expect(
    channelMap.models.connectProvider.request.safeParse({ ...request, providerId: 'anthropic' })
      .success
  ).toBe(true);
});
