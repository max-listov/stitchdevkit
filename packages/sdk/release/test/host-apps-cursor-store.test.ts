import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { HostAppIdentity } from '../src/host-apps/contract.ts';
import { createFailureCursorStore } from '../src/host-apps/failure-cursor.ts';
import { createHostAppsLogCursorStore } from '../src/host-apps/log-cursors.ts';

const tempRoot = temporaryRoots();
const ISSUED = '2026-10-19T00:00:00.000Z';
const identity: HostAppIdentity = {
  schemaVersion: 1,
  projectId: 'catalog-app',
  deploymentId: 'primary',
  environment: 'production',
  targetId: 'api',
};
const sha = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);

test('a failure cursor file written before the stores shared a module is still read', async () => {
  const directory = await tempRoot('devkit-cursor-store-failure-');
  const token = `haf1_${'A'.repeat(43)}`;
  await writeFile(
    path.join(directory, `${token}.json`),
    `${JSON.stringify({
      schema: 'host-app-failure-event-cursor-state/v1',
      identity,
      releaseSha: sha,
      catalogRevisionSha256: sha256,
      afterSequence: 7,
      issuedAt: ISSUED,
      expiresAt: '2026-11-18T00:00:00.000Z',
    })}\n`,
  );
  await chmod(path.join(directory, `${token}.json`), 0o640);
  const store = createFailureCursorStore({
    directory,
    now: () => new Date('2026-10-20T00:00:00.000Z'),
  });
  expect(await store.read(token)).toMatchObject({
    status: 'ok',
    state: { afterSequence: 7, releaseSha: sha },
  });
  const later = createFailureCursorStore({
    directory,
    now: () => new Date('2026-11-18T00:00:00.000Z'),
  });
  expect(await later.read(token)).toEqual({ status: 'expired' });
});

test('a log cursor file written before the stores shared a module is still read', async () => {
  const directory = await tempRoot('devkit-cursor-store-log-');
  const token = `hal1_${'B'.repeat(43)}`;
  await writeFile(
    path.join(directory, `${token}.json`),
    `${JSON.stringify({
      schema: 'host-apps-log-cursor-state/v1',
      identity,
      releaseSha: sha,
      sourceSha256: sha256,
      backend: { kind: 'file', dev: 1, ino: 2, offset: 3 },
      issuedAt: ISSUED,
      expiresAt: '2026-10-19T00:15:00.000Z',
    })}\n`,
  );
  const store = createHostAppsLogCursorStore({
    directory,
    now: () => new Date('2026-10-19T00:10:00.000Z'),
  });
  expect(await store.read(token)).toMatchObject({
    status: 'ok',
    state: { backend: { kind: 'file', offset: 3 } },
  });
  const later = createHostAppsLogCursorStore({
    directory,
    now: () => new Date('2026-10-19T00:15:00.000Z'),
  });
  expect(await later.read(token)).toEqual({ status: 'expired' });
});

test('both stores write one file form and keep their own life', async () => {
  const root = await tempRoot('devkit-cursor-store-issue-');
  const now = new Date(ISSUED);
  const failures = createFailureCursorStore({
    directory: path.join(root, 'failure'),
    now: () => now,
  });
  const logs = createHostAppsLogCursorStore({
    directory: path.join(root, 'log'),
    now: () => now,
  });
  const failure = await failures.issue({
    identity,
    releaseSha: sha,
    catalogRevisionSha256: sha256,
    afterSequence: 1,
  });
  const log = await logs.issue({
    identity,
    releaseSha: sha,
    sourceSha256: sha256,
    backend: { kind: 'file', dev: 1, ino: 2, offset: 3 },
  });
  expect(failure).toMatch(/^haf1_/);
  expect(log).toMatch(/^hal1_/);
  const written: Array<[string, string, number]> = [
    [path.join(root, 'failure'), failure, 30 * 24 * 60 * 60 * 1_000],
    [path.join(root, 'log'), log, 15 * 60 * 1_000],
  ];
  for (const [directory, token, lifeMs] of written) {
    expect(await readdir(directory)).toEqual([`${token}.json`]);
    const text = await readFile(path.join(directory, `${token}.json`), 'utf8');
    expect(text.endsWith('}\n')).toBeTrue();
    expect(Date.parse(JSON.parse(text).expiresAt) - now.getTime()).toBe(lifeMs);
  }
  expect(await failures.read(log)).toEqual({ status: 'unavailable' });
  expect(await logs.read(failure)).toEqual({ status: 'unavailable' });
});

test('a directory that is a symlink is not a cursor store', async () => {
  const root = await tempRoot('devkit-cursor-store-link-');
  await mkdir(path.join(root, 'real'));
  await Bun.$`ln -s ${path.join(root, 'real')} ${path.join(root, 'link')}`.quiet();
  const store = createHostAppsLogCursorStore({
    directory: path.join(root, 'link'),
    now: () => new Date(ISSUED),
  });
  await expect(
    store.issue({
      identity,
      releaseSha: sha,
      sourceSha256: sha256,
      backend: { kind: 'file', dev: 1, ino: 2, offset: 3 },
    }),
  ).rejects.toThrow('owned directory');
});
