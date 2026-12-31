import { expect, test } from 'bun:test';
import { observeProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A run takes minutes to reach the memory it needs. Until then the machine showed that memory as free, so the next
 * run was let in by the same gigabytes, and the two did not fit together.
 */

const tempRoot = temporaryRoots();
const GIB = 1_024 ** 3;

async function machine(freeGib: number) {
  const stateRoot = await tempRoot('devkit-promised-memory-');
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed') throw new Error('process-identity-unavailable');
  const state: { free: number; held: Map<number, number> | null } = {
    free: freeGib,
    held: new Map(),
  };
  let pid = 9_000;
  const ask = (
    label: string,
    needs: number,
    options: Partial<Parameters<typeof admitRun>[0]> = {},
  ) => {
    pid += 1;
    return admitRun({
      stateRoot,
      concurrentRuns: 3,
      label,
      pid,
      probeOwner: probeWhere(() => true),
      readProcessIdentity: async (of) => ({ ...own.instance, startId: String(of) }),
      needsFree: {
        bytes: needs * GIB,
        from: 'what --memory-mb says',
        available: async () => state.free * GIB,
        measureHeld: async () =>
          state.held && new Map([...state.held].map(([of, gib]) => [of, gib * GIB])),
      },
      ...options,
    });
  };
  return { state, ask, lastPid: () => pid };
}

function granted(outcome: RunAdmissionOutcome) {
  if (outcome.status !== 'admitted') throw new Error(JSON.stringify(outcome));
  return outcome;
}

test('two runs that do not fit together do not go side by side, though the second comes at once', async () => {
  const { state, ask, lastPid } = await machine(40);
  const first = granted(await ask('first', 25));
  const firstPid = lastPid();
  expect(await ask('second', 25)).toMatchObject({
    status: 'refused',
    reason: 'run-admission-machine-busy',
    detail: expect.stringContaining(
      'it needs 25.0 GiB, and 15.0 GiB is free beside 25.0 GiB promised to the runs that work.',
    ),
  });
  /* One that fits into the rest starts, and what it was promised is counted too. */
  const small = granted(await ask('small', 10));
  expect(await ask('another', 10)).toMatchObject({ status: 'refused' });
  await small.release();

  /* What the first one holds is gone from the free memory already, and is not counted twice. */
  state.held = new Map([[firstPid, 20]]);
  state.free = 20;
  granted(await ask('fits', 15));
  await first.release();
});

test('a run that holds more than it was promised leaves the free memory as it is', async () => {
  const { state, ask, lastPid } = await machine(40);
  granted(await ask('first', 5));
  state.held = new Map([[lastPid(), 30]]);
  state.free = 10;
  granted(await ask('second', 10));
});

test('a run out of turn is let in by what nobody was promised', async () => {
  const { ask } = await machine(40);
  granted(await ask('first', 25));
  const urgent = (bytes: number) =>
    ask('urgent', 1, {
      concurrentRuns: 1,
      outOfTurn: {
        word: { words: 'now', source: 'message 1' },
        memory: { bytes: bytes * GIB, measureAvailableBytes: async () => 40 * GIB },
      },
    });
  expect(await urgent(16)).toMatchObject({
    reason: 'run-workload-headroom-insufficient',
    detail: expect.stringContaining('promised to the runs that work='),
  });
  granted(await urgent(15));
});

test('what the others hold and could not be measured keeps nobody back', async () => {
  const { state, ask } = await machine(40);
  granted(await ask('first', 25));
  state.held = null;
  granted(await ask('second', 25));
});
