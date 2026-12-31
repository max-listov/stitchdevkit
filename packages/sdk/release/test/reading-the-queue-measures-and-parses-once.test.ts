import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { machineState } from '../src/node/machine-overload.ts';
import { resolveNodeQueueState } from '../src/node/run-policy.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import {
  DELIVERIES_DIRECTORY,
  deliveriesGoingFirst,
  readHistory,
} from '../src/run/delivery-history.ts';
import { endDelivery, openDelivery, startDelivery } from '../src/run/delivery-store.ts';
import { readResolvedNodeQueue } from '../src/run/node-queue.ts';
import { NOTHING_EXPECTED } from '../src/run/run-expected.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

/*
 * A window that follows the queue reads it once a second. With a run waiting, each reading started `sysctl` on a
 * Mac and parsed half a megabyte of deliveries nobody had touched for an hour.
 */

const tempRoot = temporaryRoots();

test('ten readings of the queue with a run waiting measure the swap once, and an admission measures it anew', async () => {
  const nodeRoot = await tempRoot('devkit-queue-read-');
  const stateRoot = path.join(nodeRoot, 'run-queue');
  await mkdir(stateRoot, { recursive: true });
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  await writeNodeSettings(path.dirname(profileFile), {
    places: 1,
    'queue-folder': stateRoot,
    'load-limit': 0,
    'swap-limit': 5,
  });
  const entry = await enterRunQueue({
    stateRoot,
    label: 'tests',
    waitSeconds: 600,
    project: 'example',
    priority: 0,
    expected: NOTHING_EXPECTED,
  });
  const node = await resolveNodeQueueState(profileFile);
  if (node === null) throw new Error('the node has a queue');
  let asked = 0;
  const usedSwap = async (): Promise<number> => {
    asked += 1;
    throw new Error(`no answer ${asked}`);
  };
  const read = () =>
    readResolvedNodeQueue(node, new Date().toISOString(), { machine: { usedSwap } });
  const queues = await Promise.all([read(), read(), read()]);
  for (let index = 0; index < 7; index += 1) queues.push(await read());
  for (const queue of queues)
    expect(queue).toMatchObject({
      status: 'ok',
      waiters: [{ label: 'tests' }],
      machine: { status: 'unmeasured', detail: expect.stringContaining('no answer 1') },
    });
  expect(asked).toBe(1);

  for (let index = 0; index < 3; index += 1)
    await machineState({ load: 0, swap: 5 }, { usedSwap });
  expect(asked).toBe(4);
  await entry.leave();
});

test('a file of deliveries is parsed again only after somebody wrote it', async () => {
  const root = await tempRoot('devkit-deliveries-read-');
  const store = { progressRoot: root };
  const start = (product: string, goesFirst: boolean) =>
    startDelivery(
      {
        ...{ project: 'example', product, thisMachine: 'node' },
        ...{ labels: [], goesFirst, startedBy: null },
      },
      store,
    );
  let parsed = 0;
  const first = async () => {
    parsed = 0;
    const found = await deliveriesGoingFirst(root, async (file) => {
      parsed += 1;
      return await readHistory(file);
    });
    return [...found.values()].map(({ product }) => product).sort();
  };
  expect(await first()).toEqual([]);
  await start('app', true);
  await start('site', false);
  expect(await first()).toEqual(['app']);
  expect(parsed).toBe(2);
  expect(await first()).toEqual(['app']);
  expect(parsed).toBe(0);

  /* The next reading sees a change, and parses the changed file alone. */
  const app = await openDelivery({ project: 'example', product: 'app' }, store);
  await endDelivery(app, { state: 'installed' }, store);
  expect(await first()).toEqual([]);
  expect(parsed).toBe(1);
  await start('app', true);
  expect(await first()).toEqual(['app']);

  /* Also one that keeps the length of the file, and one that leaves nothing to read. */
  const directory = path.join(root, DELIVERIES_DIRECTORY);
  const files = (await readdir(directory))
    .filter((file) => file.endsWith('.json'))
    .map((file) => path.join(directory, file));
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    await writeFileAtomic(file, text.replaceAll('"app"', '"abc"'), { mode: 0o660 });
  }
  expect(await first()).toEqual(['abc']);
  for (const file of files) await writeFileAtomic(file, '{}', { mode: 0o660 });
  expect(await first()).toEqual([]);
});
