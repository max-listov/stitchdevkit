import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { type CompressorMeter, machineOverload } from '../src/node/machine-overload.ts';
import { resolveNodeQueueState } from '../src/node/run-policy.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { describeCompressor, percent } from '../src/run/compressor-hold.ts';
import { readResolvedNodeQueue } from '../src/run/node-queue.ts';
import { NOTHING_EXPECTED } from '../src/run/run-expected.ts';
import {
  measureCompressorShare,
  shareFromSysctl,
  sysctlNumber,
} from '../src/system/compressor-segments.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * A Mac had 28 to 43% of its room for compressed memory taken while the queue let run after run in, because it read
 * the free memory and the swap alone. Minutes later that room ended and the kernel stopped the machine.
 */

const tempRoot = temporaryRoots();

/** A queue of three places on a machine whose share a test sets; `null` is one without the figure. */
async function machine() {
  const nodeRoot = await tempRoot('devkit-compressor-');
  const stateRoot = await stageRunQueue(nodeRoot, 3);
  await mkdir(path.join(stateRoot, 'run-places'), { recursive: true });
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const state: { share: number | null | Error; asked: number } = { share: 0, asked: 0 };
  const compressor: CompressorMeter = async () => {
    state.asked += 1;
    if (state.share instanceof Error) throw state.share;
    return state.share;
  };
  const said: string[] = [];
  const ask = async (
    label: string,
    options: Partial<Parameters<typeof admitRun>[0]> = {},
  ) => {
    const { limits, compressorShare } = machineOverload(
      { policyDirectory: path.dirname(profileFile), stateRoot },
      (_, detail) => said.push(detail),
      { compressor },
    );
    const outcome = await admitRun({
      stateRoot,
      concurrentRuns: 3,
      label,
      ...limits,
      ...options,
    });
    return { outcome, share: compressorShare() };
  };
  const show = async () => {
    const node = await resolveNodeQueueState(profileFile);
    if (node === null) throw new Error('the node has a queue');
    const queue = await readResolvedNodeQueue(node, new Date().toISOString(), {
      /* A meter of its own: a reader is shown a reading of up to five seconds ago. */
      machine: { compressor: () => compressor() },
    });
    if (queue.status !== 'ok') throw new Error(JSON.stringify(queue));
    return { queue, lines: renderNodeQueue(queue) };
  };
  return { state, said, stateRoot, ask, show };
}

function granted({ outcome }: { outcome: RunAdmissionOutcome }) {
  if (outcome.status !== 'admitted') throw new Error(JSON.stringify(outcome));
  return outcome;
}
const WORD = { outOfTurn: { word: { words: 'now', source: 'message 1' } } };

test('a run waits from 40% beside another one, and starts again below 30%', async () => {
  const { state, ask } = await machine();
  state.share = 0.41;
  /* Work outside the queue may keep the share up all day, so one run at a time goes on. */
  const works = granted(await ask('works'));
  state.share = 0.4;
  expect((await ask('next')).outcome).toMatchObject({
    status: 'refused',
    reason: 'run-admission-machine-busy',
    detail:
      'the machine is overloaded: 40.0% of the room for compressed memory is taken, and at 100% macOS stops; a new run waits from 40.0% until it is below 30.0%. It starts when that is over, or when no other run works and it is the next.',
    waitsOn: { holders: [{ label: 'works' }] },
  });
  /* It is remembered between the asks, which are those of different processes. */
  state.share = 0.3;
  expect((await ask('next')).outcome.status).toBe('refused');
  state.share = 0.29;
  const next = await ask('next');
  expect(next.share).toBe(0.29);
  await granted(next).release();
  /* On the way up it is held at the upper figure again. */
  state.share = 0.39;
  await granted(await ask('next')).release();
  await works.release();
});

test('from 60% nobody starts, not alone and not by a word', async () => {
  const { state, ask } = await machine();
  state.share = 0.6;
  const refused = {
    status: 'refused',
    reason: 'run-admission-machine-busy',
    detail: expect.stringMatching(
      /^the machine is about to run out of compressed memory: 60\.0% .* from 60\.0% no run starts and the newest one is stopped\. It starts when that is over\.$/,
    ),
  };
  expect((await ask('alone')).outcome).toMatchObject(refused);
  expect((await ask('urgent', WORD)).outcome).toMatchObject(refused);
  state.share = 0.599;
  const alone = granted(await ask('alone'));
  await granted(await ask('urgent', WORD)).release();
  await alone.release();
});

test('one ask for a place reads the figure once', async () => {
  const { state, ask } = await machine();
  const works = granted(await ask('works'));
  state.asked = 0;
  await granted(await ask('next')).release();
  expect(state.asked).toBe(1);
  await works.release();
});

test('what could not be measured holds nobody back and is said, and a machine without the figure is as before', async () => {
  const { state, said, ask, show } = await machine();
  const works = granted(await ask('works'));
  state.share = new Error('no answer in 5 s');
  const blind = await ask('blind');
  await granted(blind).release();
  expect(blind.share).toBeNull();
  const unmeasured =
    'the room for compressed memory could not be measured, so it holds no run back: Error: no answer in 5 s';
  expect(said).toEqual([unmeasured]);
  expect((await show()).lines[1]).toBe(`  ${unmeasured}`);

  state.share = null;
  const without = await ask('without');
  await granted(without).release();
  expect(without.share).toBeUndefined();
  expect(said).toHaveLength(1);
  const shown = await show();
  expect(shown.queue.compressor).toEqual({ status: 'absent' });
  expect(shown.lines[1]).toBe(
    '  compressed memory: this machine has no measure of its room',
  );
  await works.release();
});

test('the queue shows the figure whether anybody waits or not, and what it does to the next run', async () => {
  const { state, stateRoot, ask, show } = await machine();
  const works = granted(await ask('works'));
  state.share = 0.1301;
  expect((await show()).lines[1]).toBe(
    '  compressed memory: 13.0% of its room is taken; at 100% macOS stops',
  );
  const { waitId, leave } = await enterRunQueue({
    ...{ stateRoot, label: 'waits', waitSeconds: 600, project: null, priority: 0 },
    expected: { ...NOTHING_EXPECTED, usualMs: 1_000 },
  });
  state.share = 0.45;
  expect((await ask('waits', { waitId })).outcome.status).toBe('refused');
  state.share = 0.35;
  const held = await show();
  expect(held.queue.compressor).toEqual({
    status: 'measured',
    share: 0.35,
    starts: 'beside-none',
  });
  expect(held.lines.slice(1, 3)).toEqual([
    '  compressed memory: 35.0% of its room is taken, and no run starts beside another one; at 100% macOS stops',
    `  the machine is overloaded: ${describeCompressor(0.35)}. No run starts beside another one until that is over`,
  ]);
  await works.release();
  state.share = 0.7;
  const full = await show();
  expect(full.queue.compressor).toMatchObject({ starts: 'none' });
  expect(full.queue.waiters[0]?.expectedWaitMs).toBeNull();
  expect(full.lines[2]).toEndWith('. No run starts until that is over');
  await leave();
});

test('the figure is read as macOS says it, and one that is not there is told from one that cannot be read', async () => {
  const answer =
    (exitCode: number, stdout: string, stderr = '') =>
    async () => ({ exitCode, stdout, stderr });
  const measure = (ask: ReturnType<typeof answer>) =>
    measureCompressorShare({ platform: 'darwin', ask });
  expect(await measure(answer(0, '219780\n1677721\n'))).toBeCloseTo(0.131, 3);
  expect(
    await measure(answer(1, '', "sysctl: unknown oid 'vm.compressor.segment.total'\n")),
  ).toBeNull();
  for (const unreadable of [answer(1, ''), answer(0, ''), answer(0, '5\n0\n')])
    await expect(measure(unreadable)).rejects.toThrow('compressed-memory-unreadable');
  /* Linux is not asked at all. */
  expect(
    await measureCompressorShare({
      platform: 'linux',
      ask: async () => {
        throw new Error('asked');
      },
    }),
  ).toBeNull();
  expect(shareFromSysctl('1\n4\n')).toBe(0.25);

  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, 1_677_721n, true);
  expect(sysctlNumber(bytes, 4)).toBe(1_677_721);
  expect(sysctlNumber(bytes, 8)).toBe(1_677_721);
  expect(sysctlNumber(bytes, 0)).toBeNull();
  /* A figure is never said as one it has not reached. */
  expect(percent(0.3999)).toBe('39.9%');
});
