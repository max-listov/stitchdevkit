import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { resolveConsumerInstallRoots } from '../src/consumer-install-roots.ts';
import { assertConsumerSdkTopology } from '../src/consumer-sdk-topology.ts';

const temporary = temporaryRoots();
test('a workspace member and standalone tooling declare one package without an extra root provider', async () => {
  const root = await temporary('sdk-topology-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', workspaces: ['apps/*'] }),
  );
  const items: Array<{ name: string; packageFile: string; nextSpec: string }> = [];
  for (const directory of ['apps/backend', 'scripts/release']) {
    await mkdir(path.join(root, directory), { recursive: true });
    const packageFile = path.join(root, directory, 'package.json');
    await writeFile(
      packageFile,
      JSON.stringify({
        name: directory,
        devDependencies: { stitchdevkit: 'file:tool.tgz' },
      }),
    );
    items.push({ name: 'stitchdevkit', packageFile, nextSpec: 'file:tool.tgz' });
  }
  const topology = await resolveConsumerInstallRoots(
    root,
    items.map((item) => item.packageFile),
  );
  expect(topology.roots).toEqual([root, path.join(root, 'scripts/release')]);
  const inspect = (entries: typeof items, packageContents: Record<string, string> = {}) =>
    assertConsumerSdkTopology({
      consumerRoot: root,
      items: entries,
      packageRoots: topology.packageRoots,
      packageContents,
      sdkDependencies: { stitchkit: '0.109.1', zod: '4.6.5' },
      sdkPeers: {},
    });
  await expect(inspect(items)).resolves.toBeUndefined();
  const member = items[0];
  if (!member) throw new Error('Workspace member fixture missing');
  const changed = { ...member, nextSpec: 'file:other.tgz' };
  await expect(inspect([changed])).rejects.toThrow('sdk-declaration-mismatch');
  await expect(inspect([{ ...member, name: '@stitchdevkit/release' }])).rejects.toThrow(
    'sdk-package-set-invalid',
  );
  await expect(
    inspect([changed], {
      [member.packageFile]: JSON.stringify({
        devDependencies: { stitchdevkit: 'file:other.tgz' },
      }),
    }),
  ).resolves.toBeUndefined();
  await expect(
    inspect([member], {
      [member.packageFile]: JSON.stringify({
        devDependencies: { stitchdevkit: 'file:tool.tgz' },
        optionalDependencies: { stitchdevkit: 'file:tool.tgz' },
      }),
    }),
  ).rejects.toThrow('sdk-declaration-mismatch');
});
