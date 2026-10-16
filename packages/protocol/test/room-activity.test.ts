import { expect, it } from 'vitest';
import { roomActivitySchema } from '../src/index.js';

it('validates the room activity shape and gives human decisions precedence', () => {
  expect(
    roomActivitySchema.parse({
      roomId: 'room',
      state: 'needs_you',
      workingCount: 2,
      needsYouCount: 1,
    })
  ).toMatchObject({ state: 'needs_you', workingCount: 2, needsYouCount: 1 });
  for (const value of [
    { state: 'idle', workingCount: 1, needsYouCount: 0 },
    { state: 'working', workingCount: 1, needsYouCount: 1 },
    { state: 'needs_you', workingCount: 0, needsYouCount: 0 },
    { state: 'working', workingCount: -1, needsYouCount: 0 },
  ])
    expect(roomActivitySchema.safeParse({ roomId: 'room', ...value }).success).toBe(false);
});
