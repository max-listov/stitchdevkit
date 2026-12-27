import { expect, test } from 'bun:test';
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { launchFilesInPlace, writeLaunchFiles } from '../src/dev-stand/launch-files.ts';
import { letServicesEnterStateRoot } from '../src/node/state-root-access.ts';

const tempRoot = temporaryRoots();
const modeOf = async (directory: string) => (await stat(directory)).mode & 0o777;

test('a state root made for its owner alone is entered by a service, and stays unlisted', async () => {
  const root = await tempRoot('state-root-');
  await chmod(root, 0o700);
  const data = path.join(root, 'stitchdevkit');
  const stateRoot = path.join(data, 'apps');
  await mkdir(stateRoot, { recursive: true });
  await chmod(stateRoot, 0o750);
  await chmod(data, 0o750);
  await letServicesEnterStateRoot(stateRoot);
  expect(await modeOf(data)).toBe(0o751);
  expect(await modeOf(stateRoot)).toBe(0o751);
  expect(await modeOf(root)).toBe(0o700);
});

test('one that is absent is made so, and a folder of somebody else above it is left alone', async () => {
  const root = await tempRoot('state-root-');
  await chmod(root, 0o700);
  await letServicesEnterStateRoot(path.join(root, 'state'));
  expect(await modeOf(path.join(root, 'state'))).toBe(0o751);
  expect(await modeOf(root)).toBe(0o700);
});

test('a stand is installed again once what its units start from is gone or closed', async () => {
  const root = await tempRoot('state-root-');
  const stateRoot = path.join(root, 'stitchdevkit', 'apps');
  const link = path.join(stateRoot, 'dev-stand-names', 'web', 'process-names', 'web');
  const environment = path.join(stateRoot, 'dev-stand-names', 'web', 'one.env');
  const units = [
    {
      unit: 'web.service',
      named: { link, target: process.execPath },
      environmentFile: { path: environment, contents: 'PORT="41000"\n' },
    },
  ];
  const inPlace = () => launchFilesInPlace(stateRoot, units);
  expect(await inPlace()).toBe(false);
  await writeLaunchFiles(stateRoot, units);
  expect(await inPlace()).toBe(true);
  for (const spoil of [
    () => chmod(stateRoot, 0o750),
    () => rm(link),
    () => rm(environment),
  ]) {
    await spoil();
    expect(await inPlace()).toBe(false);
    await writeLaunchFiles(stateRoot, units);
    expect(await inPlace()).toBe(true);
  }
});
