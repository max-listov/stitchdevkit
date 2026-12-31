import { expect } from 'bun:test';
import {
  copyFile,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { NODE_RUN_QUEUE_ENVIRONMENT } from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { runQueueFile } from '../src/run/admission-registry.ts';
import { readNodeQueue } from '../src/run/node-queue.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

/** A node with one run place, and a program of its generation 1.0.0 that starts runs. */
async function nodeWithQueue() {
  const node = await configured();
  const queue = await stageRunQueue(node.targetRoot, 1);
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  const engine = path.join(node.libraryRoot, '1.0.0', 'engine');
  await mkdir(path.dirname(engine), { recursive: true });
  await copyFile(process.execPath, engine);
  const started: ReturnType<typeof spawnUnderTest>[] = [];
  const order = path.join(node.root, 'order.log');
  await writeFile(order, '');
  return {
    node,
    queue,
    order,
    snapshot: () => readNodeQueue({ profileFile }),
    /** A run of that generation, which says its name when its turn comes and ends when `<name>.go` is there. */
    run: (name: string) => {
      const script = `
        import { appendFileSync, existsSync } from 'node:fs';
        appendFileSync(${JSON.stringify(order)}, ${JSON.stringify(`${name}\n`)});
        while (!existsSync(${JSON.stringify(path.join(node.root, `${name}.go`))})) await Bun.sleep(20);
      `;
      const child = spawnUnderTest(
        [
          engine,
          RUN_PLACE_CLI,
          '--label',
          name,
          '--kind',
          'test',
          '--wait',
          '120',
          '--',
          engine,
          '-e',
          script,
        ],
        {
          cwd: node.root,
          env: {
            ...Bun.env,
            [NODE_ROOT_ENVIRONMENT]: node.targetRoot,
            [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
            DEVKIT_NODE_RUN: undefined,
            DEVKIT_RUN_PROGRESS: undefined,
          },
          stdout: 'ignore',
          stderr: 'ignore',
        },
      );
      started.push(child);
      return child;
    },
    /** A process of that generation the queue does not know. */
    stray: () => {
      const child = spawnUnderTest(
        [engine, '-e', 'for await (const _ of Bun.stdin.stream()) {}'],
        { stdin: 'pipe', stdout: 'ignore' },
      );
      started.push(child);
      return child;
    },
    go: (name: string) => writeFile(path.join(node.root, `${name}.go`), ''),
    update: () =>
      runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        verify: verified,
        apply: async ({ version }) => {
          await mkdir(path.join(node.libraryRoot, version), { recursive: true });
          await rm(path.join(node.libraryRoot, 'current'));
          await symlink(
            path.join(node.libraryRoot, version),
            path.join(node.libraryRoot, 'current'),
          );
          return { ok: true, detail: 'fixture install' };
        },
        previousWriters: { drainMs: 200, pollMs: 20 },
      }),
    current: () => readlink(path.join(node.libraryRoot, 'current')),
    stop: () => Promise.all(started.map((child) => stopProcessGroup(child))),
  };
}

type Queue = Awaited<ReturnType<typeof nodeWithQueue>>;

/** One run holds the place and two more stand in line, in this order. */
async function holderAndTwoWaiting(on: Queue) {
  const children = [on.run('first')];
  await until(async () => (await readFile(on.order, 'utf8')) === 'first\n', 30_000);
  for (const [index, name] of ['second', 'third'].entries()) {
    children.push(on.run(name));
    await until(async () => {
      const seen = await on.snapshot();
      return seen.status === 'ok' && seen.waiters.length === index + 1;
    }, 30_000);
  }
  return children;
}

nodeUpdateTest(
  'an update passes a run that holds the place and those in line, and they run in their order after it',
  async () => {
    const on = await nodeWithQueue();
    try {
      const children = await holderAndTwoWaiting(on);
      const result = await on.update();
      expect(result.detail).not.toContain('previous-writers');
      expect(result.status).toBe('updated');
      expect(path.basename(await on.current())).toBe('2.0.0');

      const after = await on.snapshot();
      if (after.status !== 'ok') throw new Error(`the queue is ${after.status}`);
      expect(after.holders.map(({ label }) => label)).toEqual(['first']);
      expect(after.waiters.map(({ label }) => label)).toEqual(['second', 'third']);

      for (const name of ['first', 'second', 'third']) await on.go(name);
      expect(await Promise.all(children.map(({ exited }) => exited))).toEqual([0, 0, 0]);
      expect(await readTextOrNull(on.order)).toBe('first\nsecond\nthird\n');
    } finally {
      await on.stop();
    }
  },
);

nodeUpdateTest(
  'a process the queue does not know still refuses the update, and the queue stays as it was',
  async () => {
    const on = await nodeWithQueue();
    try {
      const children = await holderAndTwoWaiting(on);
      const stray = on.stray();
      const result = await on.update();
      expect(result.status).toBe('failed');
      expect(result.detail).toBe(`node-update-previous-writers-alive: pids-${stray.pid}`);
      expect(path.basename(await on.current())).toBe('1.0.0');

      for (const name of ['first', 'second', 'third']) await on.go(name);
      expect(await Promise.all(children.map(({ exited }) => exited))).toEqual([0, 0, 0]);
      expect(await readTextOrNull(on.order)).toBe('first\nsecond\nthird\n');
    } finally {
      await on.stop();
    }
  },
);

nodeUpdateTest('a queue that cannot be read excuses no run', async () => {
  const on = await nodeWithQueue();
  try {
    const holder = on.run('first');
    await until(async () => (await readFile(on.order, 'utf8')) === 'first\n', 30_000);
    await writeFile(runQueueFile(on.queue), '{');
    const result = await on.update();
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('node-update-previous-writers-alive: pids-');
    expect(result.detail).toContain(String(holder.pid));
    expect(path.basename(await on.current())).toBe('1.0.0');
  } finally {
    await on.stop();
  }
});
