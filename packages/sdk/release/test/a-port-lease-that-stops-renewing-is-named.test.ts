import { expect, test } from 'bun:test';
import { until } from '../../../../test/fixtures/until.ts';
import { keepPortLeased } from '../src/runtime/port-lease-keeper.ts';

const lease = { leaseId: 'lease-a', port: 41_950 };

test('a lease the registry no longer holds is named once and renewal stops', async () => {
  const lines: string[] = [];
  let renewals = 0;
  const stop = keepPortLeased({
    lease,
    ttlMs: 30,
    intervalMs: 10,
    alive: async () => true,
    renew: async () => {
      renewals += 1;
      return renewals < 3 ? 'renewed' : 'operation-mismatch';
    },
    log: (line) => lines.push(line),
  });
  await until(() => lines.length > 0);
  // sleeps: a quiet window: a lease that is still renewed must name nothing within it.
  await Bun.sleep(60);
  stop();
  expect(lines).toEqual([
    'runtime-port-lease-lost: lease lease-a for port 41950 is operation-mismatch; the process still serves the port',
  ]);
  expect(renewals).toBe(3);
});

test('a renewal that throws is named with its cause until it succeeds again', async () => {
  const lines: { line: string; cause: unknown }[] = [];
  let attempts = 0;
  const failure = new Error('state lock unavailable');
  const stop = keepPortLeased({
    lease,
    ttlMs: 25,
    intervalMs: 10,
    alive: async () => true,
    renew: async () => {
      attempts += 1;
      if (attempts <= 3) throw failure;
      return 'renewed';
    },
    log: (line, cause) => lines.push({ line, cause }),
  });
  await until(() => attempts >= 5);
  stop();
  expect(lines.map((entry) => entry.cause)).toEqual([failure, failure, failure]);
  expect(lines[0]?.line).toContain('(1 in a row)');
  expect(lines[2]?.line).toContain('3 in a row; the lease has expired unrenewed');
});

test('a healthy lease is renewed quietly and a dead process stops the keeper', async () => {
  const lines: string[] = [];
  let renewals = 0;
  let alive = true;
  keepPortLeased({
    lease,
    ttlMs: 30,
    intervalMs: 10,
    alive: async () => alive,
    renew: async () => {
      renewals += 1;
      return 'renewed';
    },
    log: (line) => lines.push(line),
  });
  await until(() => renewals >= 3);
  alive = false;
  // sleeps: lets the stopped renewer settle before the count is taken.
  await Bun.sleep(30);
  const settled = renewals;
  // sleeps: a quiet window: no renewal and no line may follow the stop.
  await Bun.sleep(50);
  expect(renewals).toBe(settled);
  expect(lines).toEqual([]);
});
