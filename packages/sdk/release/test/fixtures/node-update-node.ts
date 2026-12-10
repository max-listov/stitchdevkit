import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeConsumerOriginProfile, writeFileExactMode } from 'stitchdevkit';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { nodeCommandPaths } from '../../src/node/commands/commands.ts';
import { createUpdateNode, offerUpdateRelease } from './node-update-origin.ts';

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
        mode: 'systemd',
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
