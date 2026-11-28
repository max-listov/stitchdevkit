import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';

/*
 * The installed `apps` is compiled and runs commands on a bounded path, so a PM2 that Bun or a
 * version manager put in the operator's home is not on it: on a Mac `apps logs` answered
 * `inventory-unavailable` for a PM2 in daily use. The installing command still has the
 * operator's PATH, and a profile that hosts PM2 records where it found it.
 */

const tempRoot = temporaryRoots();

async function install(input: { pm2Command?: string; found: string | null }) {
  const targetRoot = await tempRoot('devkit-apps-pm2-path-');
  const receipt = await installHostApps({
    packageRoot: path.resolve(import.meta.dir, '../..'),
    targetRoot,
    platform: 'darwin',
    homeDirectory: '/Users/example-user',
    nodeId: 'node-alpha',
    ...(input.pm2Command ? { pm2Command: input.pm2Command } : {}),
    resolvePm2: () => input.found,
    buildBinary: async (_source, destination) => {
      await writeFile(destination, '#!/bin/sh\nexit 0\n');
    },
  });
  return receipt.profile.pm2Command;
}

test('a PM2 profile records the PM2 the installing PATH finds', async () => {
  expect(await install({ found: '/Users/example-user/.bun/bin/pm2' })).toBe(
    '/Users/example-user/.bun/bin/pm2',
  );
});

test('a path the operator gave wins, and nothing found leaves the bare name', async () => {
  expect(
    await install({
      pm2Command: '/opt/pm2/bin/pm2',
      found: '/Users/example-user/.bun/bin/pm2',
    }),
  ).toBe('/opt/pm2/bin/pm2');
  expect(await install({ found: null })).toBeUndefined();
});
