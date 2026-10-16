import { expect, it } from 'vitest';
import { accountSessionSchema } from '../src/entities/account-session.js';

const session = {
  status: 'signed_in',
  profileId: 'a'.repeat(32),
  message: 'Signed in.',
  canSignOut: true,
  readiness: null,
};
it('keeps older sessions readable and accepts only renderer-safe optional identity fields', () => {
  expect(accountSessionSchema.parse(session).identity).toBeUndefined();
  expect(
    accountSessionSchema.parse({ ...session, identityStatus: 'ready', identity: {} }).identity
  ).toEqual({});
  for (const identity of [
    { pictureDataUrl: 'https://img.clerk.com/picture' },
    { pictureUrl: 'https://img.clerk.com/picture' },
    { email: 'invalid' },
  ])
    expect(accountSessionSchema.safeParse({ ...session, identity }).success).toBe(false);
});
