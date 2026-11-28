import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeConsumerOriginProfile, writeFileExactMode } from 'stitchdevkit';
import { needs, testRequiring } from '../../../../../test/fixtures/native-required.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { nodeCommandPaths } from '../../src/node/commands/commands.ts';
import { createUpdateNode, offerUpdateRelease } from './node-update-origin.ts';

/**
 * What the Linux updater and installer entry points lack on this run: they require the real
 * host root identity, which a macOS host does not. `null` when nothing is missing.
 */
export const nodeUpdateMissing = process.platform === 'darwin' ? null : needs.root();

/**
 * A test that drives those entry points. On a run without root it is skipped, and under
 * `DEVKIT_REQUIRE_NATIVE=1` it fails naming what is missing, like every privileged test.
 */
export const nodeUpdateTest = testRequiring(nodeUpdateMissing);

/** A complete installed generation for tests that exercise the actual verification child. */
export async function projectNodeUpdateExecutable(
  node: Awaited<ReturnType<typeof createUpdateNode>>,
  content: string,
) {
  const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  const executable = path.join(
    await realpath(path.join(node.libraryRoot, 'current')),
    'stitchdevkit-node',
  );
  await writeFileExactMode(executable, content, { mode: 0o755 });
  await mkdir(paths.binRoot, { recursive: true });
  for (const command of [
    paths.executable,
    ...Object.values(nodeCommandPaths(paths.binRoot)),
  ])
    await symlink(executable, command);
}

export async function configured(version = '1.0.0') {
  const node = await createUpdateNode(version);
  await offerUpdateRelease({ ...node, version: '2.0.0' });
  await writeConsumerOriginProfile({
    platform: 'linux',
    targetRoot: node.targetRoot,
    originRoot: path.join(node.root, 'replica'),
    publicKeyPath: node.publicKeyPath,
  });
  await writeFile(
    path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    JSON.stringify(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'fixture',
        environment: 'development',
        stateRoot: node.stateRoot,
        surfaceUpdateSource: { kind: 'local', root: node.originRoot },
      }),
    ),
  );
  return node;
}

export const verified = async ({ version }: { version: string }) =>
  ({
    version,
    planeVersion: version,
    resident: 'not-declared',
    inventory: { outcome: 'ok', errors: 0 },
  }) satisfies Awaited<
    ReturnType<
      typeof import('../../src/node/update/verification.ts').verifyInstalledNodeSurface
    >
  >;
