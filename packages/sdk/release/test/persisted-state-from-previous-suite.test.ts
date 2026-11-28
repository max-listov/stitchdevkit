import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  outstandingReservedBytes,
  RELEASE_DISK_RESERVATIONS,
} from '../src/engine/release-disk-registry.ts';
import { readState } from '../src/node/observation/release-state.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';
import { measureRunDisk } from '../src/run/admission-disk.ts';
import { kernelFileLockIsAvailable } from '../src/system/kernel-file-lock.ts';

/**
 * What a node that ran the previous suite holds on disk, read by this one.
 *
 * Every fixture is the shape the previous suite wrote, taken from its schema, not from
 * this suite's: a reader that only understands today's shape passes a test written from
 * today's writer.
 */
const tempRoot = temporaryRoots();
async function fixture(): Promise<string> {
  const root = await tempRoot('previous-suite-');
  return root;
}

const SHA = 'c'.repeat(40);

describe('release disk claims written as schema 2', () => {
  test('are refused by name; only the current schema is read', async () => {
    const root = await fixture();
    const claimId = crypto.randomUUID();
    const registry = path.join(root, RELEASE_DISK_RESERVATIONS);
    await mkdir(registry, { recursive: true });
    await writeFile(
      path.join(registry, `${claimId}.json`),
      JSON.stringify({
        schemaVersion: 2,
        claimId,
        projectId: 'previous-release',
        attemptId: crypto.randomUUID(),
        filesystem: (await measureRunDisk(root)).filesystem,
        sha: SHA,
        bytes: 1000,
        consumedBytes: 400,
        state: 'held',
        pid: process.pid,
        reservedAt: new Date().toISOString(),
      }),
    );
    await expect(outstandingReservedBytes({ stateRoot: root })).rejects.toThrow(
      `release-disk-claim-unreadable: ${claimId}.json`,
    );
  });
});

describe('a release observation index written with the removed closure keys', () => {
  test('is read with a named notice, the keys are dropped, and a wrong value is still refused', async () => {
    const root = await fixture();
    const digest = 'd'.repeat(64);
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'application',
      deploymentId: 'primary',
      environment: 'production',
    };
    const checkpoint = {
      identity,
      runtimeRoot: '/srv/application',
      ownerCursor: null,
      active: true,
      accepted: true,
      closureRetainedFrom: '2026-10-05T10:00:00.000Z',
    };
    const closure = {
      schema: 'release-producer-closure/v1',
      admissionRevision: 3,
      lastOwnerTime: '2026-10-05T10:00:00.000Z',
      clock: 'verified',
      attempts: {},
      projectionRevision: 3,
      retiredThrough: null,
      retainedFrom: '2026-10-05T10:00:00.000Z',
      invalidations: [],
    };
    const document = {
      schema: 'node-release-observation-index/v1',
      sequence: 0,
      records: [],
      checkpoints: { [digest]: checkpoint },
      expiredCursors: [],
      expiredReferences: [],
      logCursors: {},
      liveLogCursors: {},
      duplicates: 0,
      closure,
    };
    await writeFile(path.join(root, 'index.json'), `${JSON.stringify(document)}\n`);

    const loaded = await readState(root);

    expect(loaded.unknownKeys).toEqual(
      [`checkpoints.${digest}.closureRetainedFrom`, 'closure'].sort(),
    );
    expect(Object.keys(loaded.state.checkpoints)).toEqual([digest]);
    expect('closure' in loaded.state).toBeFalse();
    expect(loaded.state.checkpoints[digest]).toEqual({
      identity: checkpoint.identity,
      runtimeRoot: checkpoint.runtimeRoot,
      ownerCursor: null,
      active: true,
      accepted: true,
    });

    await writeFile(
      path.join(root, 'index.json'),
      `${JSON.stringify({ ...document, sequence: 'not-a-number' })}\n`,
    );
    await expect(readState(root)).rejects.toThrow();
  });
});

describe('a lock path the previous suite left behind', () => {
  test('an owner-token file from the previous lock holds nothing', async () => {
    const stateRoot = await fixture();
    const file = nodeStateLockFile(stateRoot, 'previous-token');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        pid: process.pid,
        host: 'any-host',
        machineId: 'any-machine',
        token: crypto.randomUUID(),
        acquiredAt: new Date().toISOString(),
      }),
    );
    expect(
      await withNodeStateLock(
        { stateRoot, name: 'previous-token', waitMs: 200 },
        async () => 'taken',
      ),
    ).toBe('taken');
    expect(await kernelFileLockIsAvailable(file)).toBeTrue();
  });

  test('a directory at the lock path is refused by name and left in place', async () => {
    const stateRoot = await fixture();
    const file = nodeStateLockFile(stateRoot, 'directory');
    await mkdir(path.join(file, 'owner'), { recursive: true });
    await expect(
      withNodeStateLock({ stateRoot, name: 'directory', waitMs: 200 }, async () => 1),
    ).rejects.toThrow(`kernel-file-lock-path-not-regular: ${file} is a directory`);
    await expect(kernelFileLockIsAvailable(file)).rejects.toThrow(
      'kernel-file-lock-path-not-regular',
    );
    expect((await stat(file)).isDirectory()).toBeTrue();
  });

  test('a symbolic link at the lock path is refused, whether or not it points anywhere', async () => {
    const stateRoot = await fixture();
    const elsewhere = path.join(stateRoot, 'elsewhere');
    await writeFile(elsewhere, 'unrelated\n');
    const toFile = nodeStateLockFile(stateRoot, 'link-to-file');
    const dangling = nodeStateLockFile(stateRoot, 'link-dangling');
    const missing = path.join(stateRoot, 'never-created');
    await mkdir(path.dirname(toFile), { recursive: true });
    await symlink(elsewhere, toFile);
    await symlink(missing, dangling);
    const links: Array<{ name: string; file: string }> = [
      { name: 'link-to-file', file: toFile },
      { name: 'link-dangling', file: dangling },
    ];
    for (const { name, file } of links) {
      await expect(
        withNodeStateLock({ stateRoot, name, waitMs: 200 }, async () => 1),
      ).rejects.toThrow(`kernel-file-lock-path-not-regular: ${file} is a symbolic link`);
    }
    expect(await readFile(elsewhere, 'utf8')).toBe('unrelated\n');
    expect(await Bun.file(missing).exists()).toBeFalse();
  });
});
