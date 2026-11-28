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
});
