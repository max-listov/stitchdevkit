import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { timedFixture } from '../../../../test/fixtures/fixture-timing.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import { packDevkitArtifact } from './packed-devkit.ts';

/**
 * A consumer that has installed the packed SDK from its archive and nothing else: the tree a
 * program sees once the author checkout is out of reach. `sdkRoot` holds emitted JavaScript only.
 */
export async function installedSdkConsumer(
  tempRoot: TemporaryRoot,
  options: { workspaces?: readonly string[] } = {},
): Promise<{ root: string; consumer: string; sdkRoot: string }> {
  const root = await tempRoot('installed-sdk-consumer-');
  const artifact = await packDevkitArtifact(path.join(root, 'archives'));
  const consumer = path.join(root, 'consumer');
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      name: 'installed-sdk-consumer',
      type: 'module',
      ...(options.workspaces ? { workspaces: options.workspaces } : {}),
      dependencies: { stitchdevkit: `file:${artifact.archivePath}` },
    }),
  );
  await timedFixture('installed-sdk-install', () =>
    requireProcess(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--backend', 'copyfile'],
      consumer,
    ),
  );
  return {
    root,
    consumer,
    sdkRoot: path.join(consumer, 'node_modules/stitchdevkit'),
  };
}
