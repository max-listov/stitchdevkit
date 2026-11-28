import { expect, test } from 'bun:test';
import { asGateAccount, declaredGateAccount } from '../scripts/gate-account.ts';

/*
 * The release runs its gates as the node's unprivileged gate account. A local gate started as root
 * ran as root and passed four tests the release then failed. Root on a node whose release owner
 * declares a gate account now runs the stages as that account; anyone else runs them as themselves.
 */

const profile = (gateUser: string) => async () => ({ gateUser });
const missing = async (): Promise<{ gateUser: string }> => {
  throw Object.assign(new Error('absent'), { code: 'ENOENT' });
};

test('root on a release owner node runs the stages as its gate account', async () => {
  expect(await declaredGateAccount({ uid: () => 0, readProfile: profile('ml') })).toBe(
    'ml',
  );
});

test('an ordinary account, a node without a release owner and a root gate account change nothing', async () => {
  expect(
    await declaredGateAccount({ uid: () => 1000, readProfile: profile('ml') }),
  ).toBeNull();
  expect(await declaredGateAccount({ uid: () => 0, readProfile: missing })).toBeNull();
  expect(
    await declaredGateAccount({ uid: () => 0, readProfile: profile('root') }),
  ).toBeNull();
});

test('a profile that cannot be read is a refusal, not a silent run as root', async () => {
  await expect(
    declaredGateAccount({
      uid: () => 0,
      readProfile: async () => {
        throw new Error('release-owner-profile-migration-required');
      },
    }),
  ).rejects.toThrow('release-owner-profile-migration-required');
});

test('a stage keeps its command and environment and gets the account and its own home', () => {
  expect(
    asGateAccount(['bun', 'run', 'test'], { account: 'ml', home: '/s/gate-home' }),
  ).toEqual([
    'runuser',
    '-u',
    'ml',
    '--',
    'env',
    'HOME=/s/gate-home',
    'XDG_STATE_HOME=/s/gate-home/.local/state',
    'USER=ml',
    'LOGNAME=ml',
    'bun',
    'run',
    'test',
  ]);
});
