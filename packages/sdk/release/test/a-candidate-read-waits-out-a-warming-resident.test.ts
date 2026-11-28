import { expect, test } from 'bun:test';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { readCandidateSnapshot } from '../src/node/update/verification.ts';

const operator: ReturnType<typeof createHostAppsOperator> = Object.create(null);

async function listThroughTimedOutResident() {
  let stderr = '';
  const exitCode = await runHostAppsCli({
    args: ['list', '--json'],
    operator,
    residentRead: async () => {
      throw new ResidentNodeReadUnavailableError('resident read timed out', 'timeout');
    },
    write: () => {},
    stderr: (value) => {
      stderr += value;
    },
  });
  return { exitCode, signal: null, stdout: '', stderr };
}

test('a resident that timed out is named and called retryable by apps --json', async () => {
  const read = await listThroughTimedOutResident();
  expect(read.exitCode).toBe(1);
  expect(JSON.parse(read.stderr)).toMatchObject({
    error: 'RESIDENT_READ_UNAVAILABLE',
    retryable: true,
    details: { reason: 'timeout' },
  });
});

test('the candidate read repeats a resident timeout until the warmed resident answers', async () => {
  const reads = [
    await listThroughTimedOutResident(),
    await listThroughTimedOutResident(),
  ];
  const pauses: number[] = [];
  const snapshot = await readCandidateSnapshot({
    read: async () =>
      reads.shift() ?? { exitCode: 0, signal: null, stdout: '{"ok":true}', stderr: '' },
    sleep: async (ms) => {
      pauses.push(ms);
    },
  });
  expect(snapshot).toBe('{"ok":true}');
  expect(pauses).toEqual([2_000, 2_000]);
});

test('a failure the candidate does not call retryable refuses at once, with its name', async () => {
  let reads = 0;
  const refusal = await readCandidateSnapshot({
    read: async () => {
      reads += 1;
      return {
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: '{"error":"NODE_NOT_CONFIGURED","retryable":false}',
      };
    },
    sleep: async () => {},
  }).catch((error: unknown) => error);
  expect(reads).toBe(1);
  expect(refusal).toBeInstanceOf(NodeUpdateRefusal);
  expect(refusal instanceof NodeUpdateRefusal && refusal.externalDetail()).toBe(
    'node-update-candidate-read-failed: exit-1-node-not-configured',
  );
});

test('a resident still timing out when the window closes refuses the candidate', async () => {
  let clock = 0;
  let reads = 0;
  const refusal = await readCandidateSnapshot({
    read: async () => {
      reads += 1;
      return listThroughTimedOutResident();
    },
    windowMs: 5_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  }).catch((error: unknown) => error);
  expect(reads).toBe(3);
  expect(refusal instanceof NodeUpdateRefusal && refusal.externalDetail()).toBe(
    'node-update-candidate-read-failed: exit-1-resident-read-unavailable',
  );
});
