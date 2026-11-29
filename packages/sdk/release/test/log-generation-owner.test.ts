import { expect, test } from 'bun:test';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DeploymentRouteLogSourceSchema } from '../src/contract/route-logging.ts';
import { OwnedLogGenerationStateSchema } from '../src/node/logs/log-generation-contract.ts';
import {
  initializeOwnedLogGenerations,
  rotateOwnedRouteLog,
} from '../src/node/logs/log-generation-owner.ts';
import { ownedLogStateFile } from '../src/node/logs/log-generation-storage.ts';

const tempRoot = temporaryRoots();

test('generation owner refuses copytruncate/regrowth and configuration drift, and rotation keeps every generation', async () => {
  const root = await tempRoot('generation-ledger-');
  const file = path.join(root, 'access.log');
  const prefix = 'x'.repeat(4096);
  await writeFile(file, `${prefix}original-record`);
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
  let time = new Date('2026-01-01T00:00:00.000Z');
  const binding = {
    source,
    stateRoot: path.join(root, 'state'),
    configDigest: 'a'.repeat(64),
    now: () => time,
  };
  await initializeOwnedLogGenerations(binding);
  time = new Date('2026-01-01T00:01:00.000Z');
  const rotate = (over: Partial<typeof binding> = {}) =>
    rotateOwnedRouteLog({
      ...binding,
      ...over,
      logRoot: root,
      reopen: async () => {},
      inspect: async (input) => ({
        schema: 'route-log-writer-receipt/v1',
        inventorySha256: input.inventorySha256,
        capturedAt: time.toISOString(),
        sources: [],
        status: 'verified',
        reasons: [],
      }),
    });
  await writeFile(file, `${prefix}changed-record-and-longer`);
  await expect(rotate()).rejects.toThrow('prior content changed');
  await writeFile(file, `${prefix}original-record`);
  await expect(rotate({ configDigest: 'b'.repeat(64) })).rejects.toThrow(
    'binding changed',
  );
  await rotate();
  const rotated = await rotate();
  expect(rotated.generations).toHaveLength(3);
});

test('a crash after durable rotation intent blocks replay and shared rotation is refused', async () => {
  const root = await tempRoot('generation-intent-');
  const file = path.join(root, 'access.log');
  await writeFile(file, 'record');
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
    maxGenerations: 2,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  const binding = {
    source,
    stateRoot: path.join(root, 'state'),
    configDigest: 'a'.repeat(64),
  };
  await initializeOwnedLogGenerations(binding);
  await expect(
    rotateOwnedRouteLog({
      ...binding,
      logRoot: root,
      reopen: async () => {
        await appendFile(file, 'a record the fresh file already holds\n');
        throw new Error('interrupt');
      },
    }),
  ).rejects.toThrow('interrupt; still pending');
  const state = OwnedLogGenerationStateSchema.parse(
    JSON.parse(
      await readFile(ownedLogStateFile(binding.stateRoot, source.sourceId), 'utf8'),
    ),
  );
  expect(state.pending?.action).toBe('rotate');
  await expect(
    rotateOwnedRouteLog({ ...binding, logRoot: root, reopen: async () => {} }),
  ).rejects.toThrow('ambiguous owner action');
  await expect(
    rotateOwnedRouteLog({
      ...binding,
      source: {
        ...source,
        kind: 'security',
        scope: 'shared-security',
        resetCapability: 'forbidden',
      },
      logRoot: root,
      reopen: async () => {},
    }),
  ).rejects.toThrow('cannot mutate shared security');
  /* Even with explicit reseal mode, a pending rotation must refuse reconciliation. */
  await expect(
    initializeOwnedLogGenerations({
      ...binding,
      configDigest: 'b'.repeat(64),
      onOwnerBindingChange: 'reseal',
    }),
  ).rejects.toThrow('ambiguous owner action');
});

test('explicit reseal archives superseded ledger on intentional configDigest/path cutover while default refuses', async () => {
  const root = await tempRoot('generation-reseal-');
  const firstFile = path.join(root, 'access-a.log');
  const secondFile = path.join(root, 'access-b.log');
  await writeFile(firstFile, 'first-log-line\n');
  await writeFile(secondFile, 'second-log-line\n');
  const baseSource = {
    sourceId: 'nginx-access-cutover',
    kind: 'access',
    scope: 'project',
    owner: 'node-owned',
    writerId: 'nginx-example',
    file: firstFile,
    format: 'combined',
    semanticRevision: 'nginx-route-logs-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 864000,
    maxGenerations: 16,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  };
  const sourceA = DeploymentRouteLogSourceSchema.parse(baseSource);
  const sourceB = DeploymentRouteLogSourceSchema.parse({
    ...baseSource,
    file: secondFile,
  });
  const stateRoot = path.join(root, 'state');
  let now = new Date('2026-01-01T00:00:00.000Z');
  const firstState = await initializeOwnedLogGenerations({
    source: sourceA,
    stateRoot,
    configDigest: 'a'.repeat(64),
    now: () => now,
  });
  expect(firstState.revision).toBe(0);

  now = new Date('2026-01-01T00:05:00.000Z');
  /* Default binding check still refuses unannounced drift. */
  await expect(
    initializeOwnedLogGenerations({
      source: sourceB,
      stateRoot,
      configDigest: 'b'.repeat(64),
      now: () => now,
    }),
  ).rejects.toThrow('binding changed');

  /* Explicit cutover reseal archives old ledger and opens fresh frontier with incremented revision. */
  const resealed = await initializeOwnedLogGenerations({
    source: sourceB,
    stateRoot,
    configDigest: 'b'.repeat(64),
    now: () => now,
    onOwnerBindingChange: 'reseal',
  });
  expect(resealed.revision).toBe(1);
  expect(resealed.configDigest).toBe('b'.repeat(64));
  expect(resealed.generations).toHaveLength(1);
  expect(resealed.generations[0]?.file).toBe(secondFile);

  const supersededPath = `${ownedLogStateFile(stateRoot, sourceA.sourceId)}.superseded-0.json`;
  const archived = OwnedLogGenerationStateSchema.parse(
    JSON.parse(await readFile(supersededPath, 'utf8')),
  );
  expect(archived.revision).toBe(0);
  expect(archived.configDigest).toBe('a'.repeat(64));
});
