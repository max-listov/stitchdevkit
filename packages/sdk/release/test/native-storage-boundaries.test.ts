import { expect, test } from 'bun:test';
import {
  chmod,
  link,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcessSync, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { checkpoint, persist } from '../src/adapters/pm2-initial-checkpoint.ts';
import type { InitialPm2Checkpoint } from '../src/adapters/pm2-initial-contract.ts';
import {
  readLauncherJson,
  readLauncherPhase,
  writeLauncherEvidence,
} from '../src/artifact/launcher-evidence-storage.ts';
import { readDeploymentDatabases } from '../src/deployment/database-registry.ts';
import { nodeSurfaceHoldPath } from '../src/node/update/hold.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('devkit-native-storage-');
  return root;
}

test('missing optional state is absence, unsafe launcher and database paths are refusals', async () => {
  const root = await fixture();
  expect(await readLauncherPhase(root)).toBe('starting');
  expect((await readDeploymentDatabases(root)).entries).toEqual([]);
  const foreign = path.join(root, 'foreign.json');
  await writeFile(foreign, '"starting"');
  const file = path.join(root, 'phase.json');
  await symlink(foreign, file);
  await expect(readLauncherPhase(root)).rejects.toMatchObject({
    code: 'FILE_UNSAFE_LINK',
  });
  await rm(file);
  await link(foreign, file);
  await expect(readLauncherPhase(root)).rejects.toMatchObject({
    code: 'FILE_UNSAFE_LINK',
  });
  await rm(file);
  await writeFile(file, 'x'.repeat(129));
  await expect(readLauncherPhase(root)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
  await rm(file);
  await mkdir(file);
  await expect(readLauncherPhase(root)).rejects.toMatchObject({
    code: 'FILE_NOT_REGULAR',
  });
  const registry = path.join(root, 'deployment-databases.json');
  await symlink(foreign, registry);
  await expect(readDeploymentDatabases(root)).rejects.toMatchObject({
    code: 'FILE_UNSAFE_LINK',
  });
  expect(await readFile(foreign, 'utf8')).toBe('"starting"');
});

test('FIFO reads refuse without waiting for a producer and invalid UTF-8 is not JSON', async () => {
  if (process.platform === 'win32') return;
  const root = await fixture();
  const file = path.join(root, 'phase.json');
  requireProcessSync(['mkfifo', file], process.cwd());
  const start = performance.now();
  await expect(readLauncherJson(file)).rejects.toMatchObject({
    code: 'FILE_NOT_REGULAR',
  });
  expect(performance.now() - start).toBeLessThan(500);
  await rm(file);
  await writeFile(file, Uint8Array.from([0xff]));
  await expect(readLauncherJson(file)).rejects.toThrow();
});

test('launcher publication sets its exact mode despite restrictive umask', async () => {
  const root = await fixture();
  const previous = process.umask(0o077);
  try {
    await writeLauncherEvidence(root, {
      schema: 'release-launcher-evidence/v1',
      invocationId: '11111111-1111-4111-8111-111111111111',
      sha: '1'.repeat(40),
      state: 'accepted',
      acceptedAt: '2026-10-02T00:00:00.000Z',
      updatedAt: '2026-10-02T00:00:00.000Z',
      pid: null,
      processIdentity: null,
      exitCode: null,
      phase: 'accepted',
      diagnosticRef: 'lla1_11111111-1111-4111-8111-111111111111',
      stderrBytes: 0,
      stderrComplete: false,
      stderrSha256: null,
    });
  } finally {
    process.umask(previous);
  }
  expect((await stat(path.join(root, 'evidence.json'))).mode & 0o777).toBe(0o600);
});

testRequiring(missingFrom(needs.linux(), needs.root()))(
  'unreadable existing files refuse under an actual unprivileged identity',
  async () => {
    const root = await fixture();
    await chmod(root, 0o755);
    const privateSurface = path.join(root, 'private-surface');
    await mkdir(privateSurface);
    await symlink(
      path.join(privateSurface, '1.0.0'),
      path.join(privateSurface, 'current'),
    );
    await chmod(privateSurface, 0o700);
    for (const file of [
      path.join(root, 'phase.json'),
      path.join(root, 'deployment-databases.json'),
      nodeSurfaceHoldPath(root),
    ]) {
      await writeFile(file, '{}');
      await chmod(file, 0o000);
    }
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/native-permission-boundary.ts'),
        root,
      ],
      process.cwd(),
    );
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual({ permissionRefused: true, applyCalls: 0 });
  },
);

test('native registry and observation publication preserve pre/post visibility and original IO cause', async () => {
  for (const phase of ['before', 'after']) {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/native-publication-boundary.ts'),
        phase,
      ],
      process.cwd(),
      { timeoutMs: 10_000 },
    );
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual({
      phase,
      causesPreserved: true,
      visibilityQualified: true,
    });
  }
});

test('initial checkpoint no-replace has one acknowledged winner and replacement uses exact owner mode', async () => {
  const root = await fixture();
  const context = { stateRoot: root };
  const value: InitialPm2Checkpoint = {
    schemaVersion: 1,
    sha: '1'.repeat(40),
    status: 'captured',
    processes: [
      {
        name: 'worker',
        pid: 1,
        startedAt: 1,
        root,
        artifacts: {},
        statePaths: {},
        configuration: {
          name: 'worker',
          script: path.join(root, 'worker.js'),
          cwd: root,
          env: {},
          interpreter: '/usr/bin/node',
        },
      },
    ],
  };
  const contenders = [value, { ...value, sha: '2'.repeat(40) }];
  const results = await Promise.allSettled(
    contenders.map((item) => persist(context, item, true)),
  );
  expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  const winner = results.findIndex((item) => item.status === 'fulfilled');
  const acknowledged = contenders[winner];
  if (!acknowledged) throw new Error('checkpoint-winner-missing');
  expect(await checkpoint(context)).toEqual(acknowledged);
  await persist(context, { ...value, status: 'restored' }, false);
  expect((await checkpoint(context))?.status).toBe('restored');
  expect(
    (await stat(path.join(root, 'initial-adoption/checkpoint.json'))).mode & 0o777,
  ).toBe(0o600);
});

test('launcher reads retry atomic publication but bound continuous mutation and refuse corruption', async () => {
  const {
    exitCode: code,
    stdout,
    stderr,
  } = await runProcess(
    [process.execPath, path.join(import.meta.dir, 'fixtures/native-reader-mutation.ts')],
    process.cwd(),
    { timeoutMs: 10_000 },
  );
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(JSON.parse(stdout)).toEqual({
    atomicPublicationRetried: true,
    continuousMutationRefused: true,
    corruptionRefused: true,
  });
});
