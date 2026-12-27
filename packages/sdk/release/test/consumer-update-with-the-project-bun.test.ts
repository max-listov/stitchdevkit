import { expect, test } from 'bun:test';
import { copyFile, lstat, mkdir, readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CommandStartError } from '../../src/command-error.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import {
  atUpdateStep,
  withUpdateRuntime,
} from '../src/consumer-update/update-runtime.ts';
import { startLocalNpmRegistry } from './fixtures/npm-release-registry.ts';

const tempRoot = temporaryRoots();

/** `bun` among the dependencies of a project, with the link package managers make for it. */
async function installBun(root: string): Promise<string> {
  const installed = path.join(root, 'node_modules', 'bun', 'bin', 'bun.exe');
  const linked = path.join(root, 'node_modules', '.bin', 'bun');
  await mkdir(path.dirname(installed), { recursive: true });
  await mkdir(path.dirname(linked), { recursive: true });
  await copyFile(process.execPath, installed);
  await symlink('../bun/bin/bun.exe', linked);
  return linked;
}

test('the Bun of the project is copied out, runs without node_modules and leaves nothing behind', async () => {
  const root = await tempRoot('project-bun-');
  const linked = await installBun(root);
  let copy = '';
  await withUpdateRuntime({ consumerRoot: root, bunExecutable: linked }, async (bun) => {
    copy = bun;
    await Bun.$`mv ${root}/node_modules ${root}/aside`.quiet();
    expect((await Bun.$`${bun} --version`.text()).trim()).toBe(Bun.version);
  });
  expect(path.relative(root, copy)).toStartWith('..');
  expect(await lstat(copy).catch(() => null)).toBeNull();
  expect(await readdir(root)).toEqual(['aside']);
});

test('a Bun outside of the project is used where it is', async () => {
  const root = await tempRoot('project-without-bun-');
  const used = await withUpdateRuntime(
    { consumerRoot: root, bunExecutable: process.execPath },
    async (bun) => bun,
  );
  expect(used).toBe(process.execPath);
});

test('a program that did not start is named with its step, and another failure is left as it is', async () => {
  const absent = new CommandStartError('/gone/bun');
  await expect(
    atUpdateStep('bun install in .', () => Promise.reject(absent)),
  ).rejects.toThrow(
    'consumer-update-step-not-started: bun install in .: Command executable is unavailable: /gone/bun',
  );
  const other = new Error('registry answered 500');
  await expect(
    atUpdateStep('bun install in .', () => Promise.reject(other)),
  ).rejects.toBe(other);
});

test('an update started with the Bun of the project installs and verifies the release', async () => {
  const workRoot = await tempRoot('consumer-project-bun-');
  const consumerRoot = path.join(workRoot, 'consumer');
  const registry = await startLocalNpmRegistry(path.join(workRoot, 'registry'), [
    '0.296.0',
    '0.297.0',
  ]);
  try {
    await Bun.write(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({
        schemaVersion: 1,
        commands: ['bun --version'],
        attestationPath: '.devkit/gate-attestation.json',
      }),
    );
    await Bun.write(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'example-project',
          private: true,
          devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
        },
        null,
        2,
      )}\n`,
    );
    await requireProcess(['bun', 'install', '--registry', registry.url], consumerRoot, {
      environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(workRoot, 'initial-cache') },
    });
    const updated = await runConsumerUpdate({
      readOriginProfile: async () => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin.json'),
      }),
      readProfile: async () => ({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'development',
        stateRoot: path.join(workRoot, 'state'),
        surfaceUpdateSource: {
          kind: 'github-releases',
          repository: 'example/stitchdevkit',
        },
      }),
      readGithubHead: registry.githubHead('0.297.0'),
      npmRegistry: registry.url,
      bunExecutable: await installBun(consumerRoot),
      request: { root: consumerRoot, version: '0.297.0' },
    });
    expect({ status: updated.status, detail: updated.detail }).toMatchObject({
      status: 'applied',
    });
    expect(updated.npmRelease?.version).toBe('0.297.0');
  } finally {
    registry.close();
  }
}, 120_000);
