import { expect, test } from 'bun:test';
import { prepareMachineGoToolchain } from '../scripts/gates.ts';
import { GoToolchainRefusal } from '../scripts/go-toolchain.ts';

/*
 * The node gate asks for the machine's copy of the Go toolchain as root before its stages go to
 * the gate account, so the account runs root's copy instead of downloading a second one. An
 * operator's own cache is kept to, a refusal is said without stopping the run, and anything that
 * is not a refusal to provide the compiler still stops it.
 */

test('the gate prepares the machine copy, and says a refusal without stopping', async () => {
  let asked = 0;
  expect(
    await prepareMachineGoToolchain({}, async () => {
      asked += 1;
    }),
  ).toBeNull();
  expect(asked).toBe(1);
  expect(
    await prepareMachineGoToolchain({}, async () => {
      throw new GoToolchainRefusal(
        'go-toolchain-unavailable',
        'https://go.dev/dl/go.tar.gz could not be fetched',
        'Connect the machine',
      );
    }),
  ).toBe(
    'go toolchain not prepared for the gate account: go-toolchain-unavailable: https://go.dev/dl/go.tar.gz could not be fetched. Connect the machine',
  );
});

test('an operator who named a cache keeps to it, and an error that is not a refusal stops the run', async () => {
  let asked = 0;
  expect(
    await prepareMachineGoToolchain(
      { DEVKIT_GO_TOOLCHAIN_CACHE: '/srv/go-cache' },
      async () => {
        asked += 1;
      },
    ),
  ).toBeNull();
  expect(asked).toBe(0);
  await expect(
    prepareMachineGoToolchain({}, async () => {
      throw new Error('disk full');
    }),
  ).rejects.toThrow('disk full');
});
