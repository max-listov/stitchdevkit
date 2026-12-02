import { expect, test } from 'bun:test';
import { asGateAccount, declaredGateAccount } from '../scripts/gate-account.ts';

/*
 * The gates run as the node's unprivileged gate account. A gate started as root once ran as root
 * and passed four tests that failed under the account a release uses. Root on a machine whose
 * publisher profile declares a gate account runs the stages as that account; anyone else runs
 * them as themselves.
 */

const profile = (gateUser: string) => async () => ({ gateUser });
const missing = async () => null;

test('root on a machine that publishes runs the stages as its gate account', async () => {
  expect(await declaredGateAccount({ uid: () => 0, readProfile: profile('gate') })).toBe(
    'gate',
  );
});

test('an ordinary account and a machine without a publisher profile change nothing', async () => {
  expect(
    await declaredGateAccount({ uid: () => 1000, readProfile: profile('gate') }),
  ).toBeNull();
  expect(await declaredGateAccount({ uid: () => 0, readProfile: missing })).toBeNull();
});

test('a profile that cannot be read is a refusal, not a silent run as root', async () => {
  await expect(
    declaredGateAccount({
      uid: () => 0,
      readProfile: async () => {
        throw new Error('release-publisher-profile-invalid');
      },
    }),
  ).rejects.toThrow('release-publisher-profile-invalid');
});

test('a stage keeps its command and environment and gets the account and its own home', () => {
  expect(
    asGateAccount(['bun', 'run', 'test'], { account: 'gate', home: '/s/gate-home' }),
  ).toEqual([
    'runuser',
    '-u',
    'gate',
    '--',
    'env',
    'HOME=/s/gate-home',
    'XDG_STATE_HOME=/s/gate-home/.local/state',
    'USER=gate',
    'LOGNAME=gate',
    'bun',
    'run',
    'test',
  ]);
});
