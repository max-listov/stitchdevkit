import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { installedSdkConsumer } from './fixtures/installed-sdk-consumer.ts';

const tempRoot = temporaryRoots();

/*
 * `bun run` puts `node_modules/.bin` in front of the PATH. Node-only programs remain outside
 * `node_modules/.bin`, and the single unified `devkit` package bin forwards node-controller
 * commands (`consumer-update`, `update`, `source`, `hold`, `resume`, ...) to the machine's
 * independently installed `devkit` controller on PATH so a project script never updates itself
 * from inside the `node_modules` tree being replaced.
 */
const NODE_ONLY_COMMANDS = [
  'apps',
  'deployment-register',
  'deployment-retire',
  'node-epoch',
  'node-policy',
  'node-maintenance-receipt-read',
  'node-release-log-follow',
  'node-workload-run',
  'node-workload-guard',
];

const REMOVED_LEGACY_PROJECT_BINS = [
  'devkit-quality',
  'devkit-verify',
  'devkit-doctor',
  'devkit-release',
  'devkit-dev',
];

test('an installed package exposes only the unified devkit bin and none of the node-only commands', async () => {
  const { consumer } = await installedSdkConsumer(tempRoot);
  const bins = await readdir(path.join(consumer, 'node_modules/.bin'));
  for (const name of NODE_ONLY_COMMANDS) expect(bins).not.toContain(name);
  for (const name of REMOVED_LEGACY_PROJECT_BINS) expect(bins).not.toContain(name);
  /* The denominator: the single unified project CLI bin is present. */
  expect(bins).toContain('devkit');
}, 180_000);

test('a project script that calls `devkit` reaches the program installed on the machine', async () => {
  const { consumer, root } = await installedSdkConsumer(tempRoot);
  const machine = path.join(root, 'machine-bin');
  await mkdir(machine);
  const native = path.join(machine, 'devkit');
  await writeFile(native, '#!/bin/sh\necho native-controller\n');
  await chmod(native, 0o755);
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      name: 'installed-sdk-consumer',
      type: 'module',
      scripts: { 'devkit:update': 'devkit consumer-update . --check' },
      dependencies: JSON.parse(await Bun.file(path.join(consumer, 'package.json')).text())
        .dependencies,
    }),
  );
  const run = await runProcess(['bun', 'run', 'devkit:update'], consumer, {
    environment: {
      PATH: `${machine}:${Bun.env.PATH ?? ''}`,
      HOME: Bun.env.HOME ?? '',
      TMPDIR: Bun.env.TMPDIR ?? '/tmp',
    },
  });
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.stdout).toContain('native-controller');
}, 180_000);
