import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { nodeFolders } from '../packages/sdk/release/src/node/settings/folders.ts';
import { readNodeSettings } from '../packages/sdk/release/src/node/settings/node-settings.ts';
import {
  formatDevGenerationName,
  readNodeDevBuild,
} from '../packages/sdk/release/src/node/update/dev-build.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { deliverDevBuildLocally } from '../scripts/dev-delivery/local-node.ts';
import type { PackedDevBuild } from '../scripts/dev-delivery/pack.ts';
import { runUnprivileged } from './fixtures/as-unprivileged.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/** A node on macOS under a root of its own: everything of DevKit there belongs to one account. */
async function macNode() {
  const targetRoot = await tempRoot('dev-delivery-mac-');
  await writeNodeZone(targetRoot, 'inner\n');
  const where = { platform: 'darwin' as const, targetRoot, homeDirectory: '/Users/demo' };
  const paths = hostAppsPlatformPaths(where);
  const version = '0.297.0';
  const buildHash = sha256Hex('mac');
  const build: PackedDevBuild = {
    version,
    buildHash,
    generationName: formatDevGenerationName(version, buildHash),
    tarballName: `stitchdevkit-${version}.tgz`,
    tarballPath: path.join(targetRoot, `stitchdevkit-${version}.tgz`),
    suiteRoot: targetRoot,
    release: async () => {},
  };
  const deliver = (confirm: boolean) =>
    deliverDevBuildLocally({
      ...where,
      build,
      confirm,
      apply: async () => ({ ok: true, detail: 'installed' }),
    });
  return { where, paths, deliver, targetRoot };
}

test('a delivery on macOS moves the settings of the account and makes no folder of a Linux machine', async () => {
  const { where, paths, deliver, targetRoot } = await macNode();
  /* Where versions before `settings.json` keep the queue of a node on macOS. */
  const older = path.dirname(paths.stateRoot);
  await mkdir(older, { recursive: true });
  await writeFile(
    path.join(older, 'run-queue-policy.json'),
    JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 2 }),
  );

  expect((await deliver(false)).status).toBe('dry-run');
  expect((await deliver(true)).status).toBe('delivered');

  const { config, state } = nodeFolders(where);
  expect(config).toBe(path.join(targetRoot, 'Users/demo/.config/stitchdevkit'));
  expect(state).toBe(path.join(targetRoot, 'Users/demo/.local/state/stitchdevkit'));
  expect(readNodeSettings(config, (settings) => settings.places)).toBe(2);
  /* `etc` holds the mark of the zone and nothing of DevKit; `var` was never made. */
  expect((await readdir(targetRoot)).sort()).toEqual(['Users', 'etc']);
  expect(await readdir(path.join(targetRoot, 'etc'))).toEqual(['stitch']);
});

test('a dry run refuses what the delivery could not write, and neither changes anything', async () => {
  const { paths, deliver, targetRoot } = await macNode();
  await mkdir(path.join(targetRoot, 'Users/demo'), { recursive: true });
  await writeFile(path.join(targetRoot, 'Users/demo/.local'), 'a file in the way');
  for (const confirm of [false, true])
    await expect(deliver(confirm)).rejects.toThrow('dev-delivery-folder-not-writable');
  expect(await readdir(path.join(targetRoot, 'Users/demo'))).toEqual(['.local']);
  expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();
});

test('a folder of another account is refused by name before it is made', async () => {
  const module = path.join(import.meta.dir, '../scripts/dev-delivery/delivery-target.ts');
  const answers = await runUnprivileged(`
import { assertDeliveryFoldersWritable } from ${JSON.stringify(module)};
const answer = (folder) =>
  assertDeliveryFoldersWritable([folder]).then(() => 'writable', (error) => error.message);
console.log(JSON.stringify([
  await answer('/var/lib/example-node/state'),
  await answer(process.env.TMPDIR + '/not/there/yet'),
]));
`);
  expect(answers).toEqual([
    expect.stringMatching(
      /^dev-delivery-folder-not-writable: \/var\/lib\/example-node\/state .*nothing was changed$/,
    ),
    'writable',
  ]);
});
