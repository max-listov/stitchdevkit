import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createNodeReleaseLifecycleBinding } from '../src/node/release/lifecycle-notifier.ts';
import { reserveLifecycleSequence } from '../src/node/release/lifecycle-publisher-state.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';
import { ReleaseLifecycleNotificationSchema } from '../src/release/lifecycle-notification.ts';
import { kernelFileLockIsAvailable } from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('publisher-state-');
  return root;
}

test('closing cancels a publisher waiting for another writer without touching its lock', async () => {
  const root = await fixture();
  const lock = nodeStateLockFile(root, 'release-lifecycle-publisher');
  const anotherWriter = Promise.withResolvers<void>();
  const writerHolds = Promise.withResolvers<void>();
  const anotherWriterDone = withNodeStateLock(
    { stateRoot: root, name: 'release-lifecycle-publisher' },
    async () => {
      writerHolds.resolve();
      await anotherWriter.promise;
    },
  );
  await writerHolds.promise;
  const binding = createNodeReleaseLifecycleBinding(
    HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: root,
      releaseLifecycleTopic: 'example.topic',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: path.join(root, 'absent.sock'),
        timeoutMs: 1000,
        maxConcurrentNotifications: 30,
      },
    }),
  );
  if (!binding.observationNotifier) throw new Error('Missing observation notifier');
  const pending = binding
    .observationNotifier({
      schema: 'node-release-observation-change/v1',
      catalogRevision: 1,
      appendedRecords: 1,
      nextCursor: 'example-cursor',
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  // sleeps: lets the publisher reach its blocked write before it is closed.
  await Bun.sleep(50);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      binding.close().then(() => 'closed'),
      new Promise<string>((resolve) => {
        // sleeps: the bound of a race that reports a close that never finishes.
        timer = setTimeout(() => resolve('still-waiting'), 1000);
      }),
    ]);
    expect(result).toBe('closed');
    expect(await pending).toBeInstanceOf(Error);
    expect(await kernelFileLockIsAvailable(lock)).toBe(false);
    expect(
      await Bun.file(path.join(root, 'release-lifecycle-publisher.json')).exists(),
    ).toBe(false);
  } finally {
    clearTimeout(timer);
    anotherWriter.resolve();
    await anotherWriterDone;
    await pending;
    await binding.close();
  }
});
test('reserves durable sequence, changes epoch only for a new topic, and rejects corrupt state', async () => {
  const root = await fixture();
  const first = await reserveLifecycleSequence(root, 'example.topic');
  expect(first.seq).toBe(0);
  expect(await reserveLifecycleSequence(root, 'example.topic')).toEqual({
    ...first,
    seq: 1,
  });
  const changed = await reserveLifecycleSequence(root, 'other.topic');
  expect(changed.seq).toBe(0);
  expect(changed.bootId).not.toBe(first.bootId);
  const statePath = path.join(root, 'release-lifecycle-publisher.json');
  const stored = await readFile(statePath, 'utf8');
  expect(JSON.parse(stored).nextSeq).toBe(1);
  await writeFile(statePath, '{}');
  await expect(reserveLifecycleSequence(root, 'other.topic')).rejects.toThrow();
  await writeFile(statePath, 'x'.repeat(4097));
  await expect(reserveLifecycleSequence(root, 'other.topic')).rejects.toThrow(
    'byte bound',
  );
});
test('refuses symlink and non-file publisher state', async () => {
  const root = await fixture();
  const statePath = path.join(root, 'release-lifecycle-publisher.json');
  await mkdir(statePath);
  await expect(reserveLifecycleSequence(root, 'example.topic')).rejects.toThrow(
    'not a file',
  );
  await rm(statePath, { recursive: true });
  const target = path.join(root, 'other');
  await writeFile(target, 'outside');
  await symlink(target, statePath);
  await expect(reserveLifecycleSequence(root, 'example.topic')).rejects.toThrow();
  expect(await readFile(target, 'utf8')).toBe('outside');
});
test('rejects topic substitution and oversized notification before connecting', async () => {
  const root = await fixture();
  const binding = createNodeReleaseLifecycleBinding(
    HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: root,
      releaseLifecycleTopic: 'example.topic',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: path.join(root, 'absent.sock'),
      },
    }),
  );
  if (!binding.notifier) throw new Error('Missing notifier');
  const notification = ReleaseLifecycleNotificationSchema.parse({
    schema: 'release-lifecycle-change/v1',
    topic: 'other.topic',
    identity: {
      schemaVersion: 1,
      projectId: 'example',
      deploymentId: 'primary',
      environment: 'production',
    },
    invocationId: 'example',
    attemptId: null,
    sha: 'a'.repeat(40),
    state: 'running',
    stage: 'build',
    transitionOrdinal: 1,
    occurredAt: new Date().toISOString(),
    ownerCursor: 'v1-00000000000000000001',
  });
  await expect(binding.notifier(notification)).rejects.toThrow('declared topic');
  await expect(
    binding.notifier({
      ...notification,
      topic: 'example.topic',
      invocationId: 'x'.repeat(65536),
    }),
  ).rejects.toThrow('exceeds');
  await binding.close();
  await expect(binding.notifier(notification)).rejects.toThrow('closed');
});

test('oversized acknowledgement is rejected without returning unbounded diagnostics', async () => {
  const root = await fixture();
  const socketPath = path.join(root, 'wire.sock');
  const server = Bun.serve({
    unix: socketPath,
    fetch: () =>
      Response.json({
        ok: false,
        failure: 'transport',
        refusal: 'none',
        retryAfterMs: null,
        detail: 'x'.repeat(2 * 1024 * 1024),
      }),
  });
  const binding = createNodeReleaseLifecycleBinding(
    HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: root,
      releaseLifecycleTopic: 'example.topic',
      releaseLifecycleTransport: { kind: 'stitchwire-events/v1', socketPath },
    }),
  );
  try {
    if (!binding.notifier) throw new Error('Missing notifier');
    const notification = ReleaseLifecycleNotificationSchema.parse({
      schema: 'release-lifecycle-change/v1',
      topic: 'example.topic',
      identity: {
        schemaVersion: 1,
        projectId: 'example',
        deploymentId: 'primary',
        environment: 'production',
      },
      invocationId: 'example',
      attemptId: null,
      sha: 'a'.repeat(40),
      state: 'running',
      stage: 'build',
      transitionOrdinal: 1,
      occurredAt: new Date().toISOString(),
      ownerCursor: 'v1-00000000000000000001',
    });
    const outcome = await binding.notifier(notification).then(
      () => null,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    if (!(outcome instanceof Error)) throw new Error('Expected bounded failure');
    expect(outcome.message.length).toBeLessThan(1024);
  } finally {
    await binding.close();
    server.stop(true);
  }
});
