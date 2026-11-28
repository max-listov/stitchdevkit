import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, writeFileExactMode } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DeploymentRouteLogSourceSchema } from '../src/contract/route-logging.ts';
import {
  initializeOwnedLogGenerations,
  rotateOwnedRouteLog,
} from '../src/node/logs/log-generation-owner.ts';
import { reconcileOwnedLogAction } from '../src/node/logs/log-generation-reconcile.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
  writeOwnedLogState,
} from '../src/node/logs/log-generation-storage.ts';
import { inspectRouteLogWriters } from '../src/node/route/route-log-writer.ts';

const tempRoot = temporaryRoots();

async function fixture() {
  const root = await tempRoot('generation-reconcile-');
  const file = path.join(root, 'access.log');
  await writeFileExactMode(file, 'original record\n', { mode: 0o640 });
  const source = DeploymentRouteLogSourceSchema.parse({
    sourceId: 'nginx-access-example',
    kind: 'access',
    scope: 'project',
    owner: 'node-owned',
    writerId: 'nginx-example',
    file,
    format: 'combined',
    semanticRevision: 'nginx-route-logs-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 864000,
    maxGenerations: 16,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  const binding = {
    source,
    stateRoot: path.join(root, 'state'),
    configDigest: 'a'.repeat(64),
    now: () => new Date('2026-01-01T00:01:00.000Z'),
  };
  const stateFile = ownedLogStateFile(binding.stateRoot, source.sourceId);
  const initial = await initializeOwnedLogGenerations(binding);
  const pending = async () => {
    const state = await readOwnedLogState(stateFile);
    if (!state) throw new Error('fixture ledger missing');
    state.pending = {
      action: 'rotate',
      from: file,
      to: `${file}.epoch-0`,
      recordedAt: binding.now().toISOString(),
    };
    await writeOwnedLogState(stateFile, state);
    return state;
  };
  return {
    root,
    file,
    binding,
    initial,
    stateFile,
    pending,
  };
}

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

test('unperformed rotation is reconciled without touching bytes or inode; digest, owner and clock fences preserve intent', async () => {
  const f = await fixture();
  const state = await f.pending();
  const reviewedStateDigest = digest(state);
  const before = await stat(f.file);
  const request: Parameters<typeof reconcileOwnedLogAction>[0] = {
    ...f.binding,
    reviewedStateDigest,
    decision: 'confirm-not-performed',
  };
  await expect(
    reconcileOwnedLogAction({ ...request, reviewedStateDigest: 'b'.repeat(64) }),
  ).rejects.toThrow('state digest mismatch');
  await expect(
    reconcileOwnedLogAction({ ...request, configDigest: 'b'.repeat(64) }),
  ).rejects.toThrow('owner binding mismatch');
  await expect(
    reconcileOwnedLogAction({
      ...request,
      now: () => new Date('2025-12-31T23:59:59.000Z'),
    }),
  ).rejects.toThrow('clock moved backwards');
  expect(await readOwnedLogState(f.stateFile)).toEqual(state);
  const reconciled = await reconcileOwnedLogAction(request);
  expect(reconciled.pending).toBeNull();
  expect(reconciled.revision).toBe(state.revision + 1);
  expect(reconciled.generations).toEqual(state.generations);
  expect(reconciled.retiredBefore).toBeNull();
  expect(await readFile(f.file, 'utf8')).toBe('original record\n');
  const after = await stat(f.file);
  expect({ inode: after.ino, device: after.dev, mode: after.mode }).toEqual({
    inode: before.ino,
    device: before.dev,
    mode: before.mode,
  });
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow(
    'no pending generation action',
  );
});

test('ambiguous destination and changed old content cannot be confirmed unperformed', async () => {
  const f = await fixture();
  const state = await f.pending();
  const request: Parameters<typeof reconcileOwnedLogAction>[0] = {
    ...f.binding,
    reviewedStateDigest: digest(state),
    decision: 'confirm-not-performed',
  };
  const destination = state.pending?.to;
  if (!destination) throw new Error('fixture destination missing');
  await writeFile(destination, 'unrelated destination');
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow('destination exists');
  expect(await readFile(destination, 'utf8')).toBe('unrelated destination');
  await rm(destination);
  await writeFile(f.file, 'modified record\n');
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow('prior content changed');
  expect(await readOwnedLogState(f.stateFile)).toEqual(state);
  expect(await readFile(f.file, 'utf8')).toBe('modified record\n');
});

test('performed rename without an actual reopened native writer stays pending and is never repeated', async () => {
  const f = await fixture();
  const state = await f.pending();
  const destination = state.pending?.to;
  if (!destination) throw new Error('fixture destination missing');
  await rename(f.file, destination);
  await writeFileExactMode(f.file, 'new writer bytes\n', { mode: 0o640 });
  const old = await stat(destination);
  const active = await stat(f.file);
  expect(active.ino).not.toBe(old.ino);
  await expect(
    reconcileOwnedLogAction({
      ...f.binding,
      reviewedStateDigest: digest(state),
      decision: 'accept-performed',
      inspect: (input) => inspectRouteLogWriters({ ...input, writerPids: [process.pid] }),
    }),
  ).rejects.toThrow('writer not verified');
  expect(await readOwnedLogState(f.stateFile)).toEqual(state);
  expect(await readFile(destination, 'utf8')).toBe('original record\n');
  expect(await readFile(f.file, 'utf8')).toBe('new writer bytes\n');
  expect((await stat(destination)).ino).toBe(old.ino);
  expect((await stat(f.file)).ino).toBe(active.ino);
});

test('eviction accepts only a proven absent sealed file, updates its frontier, and leaves the active writer unchanged', async () => {
  const f = await fixture();
  const state = await rotateOwnedRouteLog({
    ...f.binding,
    logRoot: path.dirname(f.binding.source.file),
    reopen: async () => {},
    inspect: async (input) => ({
      schema: 'route-log-writer-receipt/v1',
      inventorySha256: input.inventorySha256,
      capturedAt: f.binding.now().toISOString(),
      sources: [],
      status: 'verified',
      reasons: [],
    }),
  });
  const sealed = state.generations[0];
  if (!sealed?.sealed) throw new Error('fixture sealed generation missing');
  state.pending = {
    action: 'evict',
    from: sealed.file,
    to: null,
    recordedAt: f.binding.now().toISOString(),
  };
  await writeOwnedLogState(f.stateFile, state);
  await writeFile(f.file, 'active remains\n');
  const active = await stat(f.file);
  const request: Parameters<typeof reconcileOwnedLogAction>[0] = {
    ...f.binding,
    reviewedStateDigest: digest(state),
    decision: 'accept-performed',
  };
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow(
    'eviction is not proven performed',
  );
  expect(await readOwnedLogState(f.stateFile)).toEqual(state);
  await rm(sealed.file);
  const accepted = await reconcileOwnedLogAction(request);
  expect(accepted.generations).toHaveLength(1);
  expect(accepted.generations[0]?.file).toBe(f.file);
  expect(accepted.pending).toBeNull();
  expect(accepted.retiredBefore).toBe(f.binding.now().toISOString());
  expect(accepted.revision).toBe(state.revision + 1);
  expect((await stat(f.file)).ino).toBe(active.ino);
  expect(await readFile(f.file, 'utf8')).toBe('active remains\n');
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow(
    'no pending generation action',
  );
});
