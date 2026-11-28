import { expect, test } from 'bun:test';
import { assertRetainedIdentity } from '../src/adapters/pm2-os-identity.ts';

const required = { uid: 1000, gid: 1000 };

test('a forward start needs the required identity', () => {
  expect(() =>
    assertRetainedIdentity({
      name: 'api',
      required,
      retained: undefined,
      restoresPredecessor: false,
    }),
  ).toThrow('pm2-runtime-identity-cutover-refused: api');
  expect(() =>
    assertRetainedIdentity({
      name: 'api',
      required,
      retained: { uid: 1000, gid: 1001 },
      restoresPredecessor: false,
    }),
  ).toThrow('pm2-runtime-identity-cutover-refused');
  assertRetainedIdentity({
    name: 'api',
    required,
    retained: required,
    restoresPredecessor: false,
  });
});

test('the way back keeps the identity the predecessor served under', () => {
  assertRetainedIdentity({
    name: 'api',
    required,
    retained: undefined,
    restoresPredecessor: true,
  });
});
