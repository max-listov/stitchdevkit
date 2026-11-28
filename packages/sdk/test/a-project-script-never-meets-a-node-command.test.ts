import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { installedSdkConsumer } from './fixtures/installed-sdk-consumer.ts';

const tempRoot = temporaryRoots();

/*
 * `bun run` puts `node_modules/.bin` in front of the PATH. A package that declared a bin under the
 * name of a program the node installs answered a project's `devkit consumer-update` with its own
 * copy, and the update refused it as not the independently installed controller. The names of the
 * node's programs are therefore not names a project's `.bin` may hold.
 */
const NODE_COMMANDS = [
  'devkit',
  'apps',
  'node-epoch',
  'node-maintenance-receipt-read',
  'node-release-log-follow',
  'node-workload-run',
  'node-workload-guard',
];

test('an installed package leaves a project the commands of a project and none of the node', async () => {
  const { consumer } = await installedSdkConsumer(tempRoot);
  const bins = await readdir(path.join(consumer, 'node_modules/.bin'));
  for (const name of NODE_COMMANDS) expect(bins).not.toContain(name);
  /* The denominator: the commands of a project are there. */
  for (const name of ['devkit-quality', 'devkit-verify', 'devkit-doctor'])
    expect(bins).toContain(name);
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
