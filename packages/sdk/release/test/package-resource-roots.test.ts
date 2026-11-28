import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import metadata from '../../package.json';
import {
  INSTALLED_COMMAND_SOURCES,
  NODE_MULTICALL_SOURCE,
} from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');

test('every host command is a Release resource under the one owning package', async () => {
  expect(metadata.name).toBe('stitchdevkit');
  expect(await Bun.file(path.join(packageRoot, 'release/package.json')).exists()).toBe(
    false,
  );
  expect(await Bun.file(path.join(packageRoot, 'quality/package.json')).exists()).toBe(
    false,
  );
  for (const resource of [
    ...Object.values(INSTALLED_COMMAND_SOURCES),
    NODE_MULTICALL_SOURCE,
  ]) {
    expect(resource.startsWith('release/src/')).toBe(true);
    expect(await Bun.file(Bun.resolveSync(`./${resource}`, packageRoot)).exists()).toBe(
      true,
    );
    expect(
      await Bun.file(path.join(packageRoot, resource.replace('release/', ''))).exists(),
    ).toBe(false);
  }
});

test('the installer defaults to owning package metadata and honours an explicit root', async () => {
  const targetRoot = await tempRoot('installer-package-root-');
  const stopped = new Error('fixture stops before any host installation');
  for (const override of [undefined, targetRoot]) {
    let observed: string | undefined;
    await expect(
      runHostAppsInstallCli({
        args: ['--target-root', targetRoot],
        uid: 0,
        platform: 'linux',
        ...(override === undefined ? {} : { packageRoot: override }),
        install: async (input) => {
          observed = input.packageRoot;
          throw stopped;
        },
      }),
    ).rejects.toBe(stopped);
    expect(observed).toBe(override ?? packageRoot);
  }
});
