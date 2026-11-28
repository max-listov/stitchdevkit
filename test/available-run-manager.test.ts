import { expect, test } from 'bun:test';
import type { RunEnvelopeManager } from '../packages/sdk/release/src/run/envelope-stop.ts';
import { probeAvailableRunManager } from './fixtures/available-run-manager.ts';

test('root qualifies the system manager even when its user manager is also reachable', async () => {
  const attempts: RunEnvelopeManager[] = [];
  expect(
    await probeAvailableRunManager({
      platform: 'linux',
      uid: 0,
      attempt: async (manager) => {
        attempts.push(manager);
        return true;
      },
    }),
  ).toBe('system');
  expect(attempts).toEqual(['system']);
});

test('a rejected system probe can use a reachable user manager without claiming system capability', async () => {
  const attempts: RunEnvelopeManager[] = [];
  expect(
    await probeAvailableRunManager({
      platform: 'linux',
      uid: 0,
      attempt: async (manager) => {
        attempts.push(manager);
        return manager === 'user';
      },
    }),
  ).toBe('user');
  expect(attempts).toEqual(['system', 'user']);
});

test('an ordinary account tries its user manager first and preserves complete refusal', async () => {
  for (const uid of [1000, undefined]) {
    const attempts: RunEnvelopeManager[] = [];
    expect(
      await probeAvailableRunManager({
        platform: 'linux',
        uid,
        attempt: async (manager) => {
          attempts.push(manager);
          return false;
        },
      }),
    ).toBeNull();
    expect(attempts).toEqual(['user', 'system']);
  }
});

test('a non-Linux host grants no scope without attempting systemd', async () => {
  let attempts = 0;
  expect(
    await probeAvailableRunManager({
      platform: 'darwin',
      uid: 0,
      attempt: async () => {
        attempts += 1;
        return true;
      },
    }),
  ).toBeNull();
  expect(attempts).toBe(0);
});
