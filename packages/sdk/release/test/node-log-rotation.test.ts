import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type DeploymentRouteLogInventory,
  DeploymentRouteLogInventorySchema,
  type NodeRouteLoggingOwnership,
  NodeRouteLoggingOwnershipSchema,
} from '../src/contract/route-logging.ts';
import { initializeOwnedLogGenerations } from '../src/node/logs/log-generation-owner.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
  writeOwnedLogState,
} from '../src/node/logs/log-generation-storage.ts';
import { rotateNodeRouteLogs } from '../src/node/release/log-rotation.ts';
import type { inspectRouteLogWriters } from '../src/node/route/route-log-writer.ts';
import { routeLogSources } from '../src/node/route/route-logging.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'rotation-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

async function fixture(maxBytes: number) {
  const root = await tempRoot('node-log-rotation-');
  const ownership: NodeRouteLoggingOwnership = NodeRouteLoggingOwnershipSchema.parse({
    schema: 'node-route-logging-owner/v1',
    nodeId: 'fixture-node',
    logRoot: path.join(root, 'logs'),
    securitySnippetFile: '/etc/nginx/scanner.conf',
    securitySnippetSha256: 'a'.repeat(64),
    securityAccessFile: path.join(root, 'security.log'),
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 864_000,
    maxGenerations: 3,
    maxBytes,
    writerUid: process.getuid?.() ?? 0,
    writerGid: process.getgid?.() ?? 0,
  });
  const sources = routeLogSources({
    identity,
    routeId: 'web',
    policy: {
      owner: 'node-owned',
      ordinary: { errorLevel: 'warn' },
      security: 'node-owned',
    },
    ownership,
  });
  const inventory: DeploymentRouteLogInventory = DeploymentRouteLogInventorySchema.parse({
    schema: 'deployment-route-log-inventory/v1',
    nodeId: 'fixture-node',
    deployment: identity,
    routeId: 'web',
    configSha256: 'b'.repeat(64),
    writerConfigSha256: 'c'.repeat(64),
    inventorySha256: 'd'.repeat(64),
    capturedAt: '2026-10-17T00:00:00.000Z',
    status: 'verified',
    reasons: [],
    contexts: [],
    sources,
    historicalBoundary: { kind: 'ownership-activation', from: null, earlier: 'gap' },
  });
  const access = sources.find((source) => source.kind === 'access');
  if (!access) throw new Error('fixture has no access source');
  await mkdir(path.dirname(access.file), { recursive: true });
  await writeFile(access.file, '');
  const reopened: string[] = [];
  const driver = {
    reopenLogs: async () => {
      reopened.push('reopen');
      await writeFile(access.file, '');
    },
  };
  const inspect: typeof inspectRouteLogWriters = async (input) => ({
    schema: 'route-log-writer-receipt/v1',
    inventorySha256: input.inventorySha256,
    capturedAt: new Date().toISOString(),
    sources: [],
    status: 'verified',
    reasons: [],
  });
  return { root, ownership, inventory, access, driver, inspect, reopened };
}

test('rotates a log that reached the size its node allows and leaves the others alone', async () => {
  const f = await fixture(400);
  await writeFile(f.access.file, 'y'.repeat(250));
  const outcomes = await rotateNodeRouteLogs({
    stateRoot: path.join(f.root, 'state'),
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: f.driver,
    inspect: f.inspect,
  });
  expect(
    outcomes
      .map((outcome) => `${outcome.sourceId.split('-')[1]}:${outcome.status}`)
      .sort(),
  ).toEqual(['access:rotated', 'error:below-limit']);
  expect(f.reopened).toEqual(['reopen']);
  /* The full file is retained beside the fresh one, and the ledger says so. */
  const names = await readdir(path.dirname(f.access.file));
  expect(names.some((name) => name.startsWith('access.log.epoch-'))).toBeTrue();
  expect((await stat(f.access.file)).size).toBe(0);
  const state = await readOwnedLogState(
    ownedLogStateFile(path.join(f.root, 'state'), f.access.sourceId),
  );
  expect(state?.generations).toHaveLength(2);
  expect(state?.pending).toBeNull();
});

test('a log below the limit is not touched', async () => {
  const f = await fixture(1_048_576);
  await writeFile(f.access.file, 'small');
  const below = await rotateNodeRouteLogs({
    stateRoot: path.join(f.root, 'state'),
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: f.driver,
    inspect: f.inspect,
  });
  expect(below.every((outcome) => outcome.status === 'below-limit')).toBeTrue();
  expect(f.reopened).toEqual([]);
});

/**
 * A writer that cannot follow the rename keeps writing to the renamed file. While the fresh file
 * holds nothing, the rename is undone: the log stays where it was and the next run tries again.
 */
test('a rotation the writer does not follow is rolled back while the fresh file is empty', async () => {
  const f = await fixture(100);
  await writeFile(f.access.file, 'z'.repeat(60));
  const stateRoot = path.join(f.root, 'state');
  const failed = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: {
      reopenLogs: async () => {
        throw new Error('nginx refused to reopen');
      },
    },
    inspect: f.inspect,
  });
  expect(failed.find((outcome) => outcome.status === 'failed')).toMatchObject({
    detail: 'rotation-reopen-unverified:nginx refused to reopen; rolled back',
  });
  expect(await readFile(f.access.file, 'utf8')).toBe('z'.repeat(60));
  expect(
    (await readdir(path.dirname(f.access.file))).filter((name) => name.includes('epoch')),
  ).toEqual([]);
  const ledger = await readOwnedLogState(ownedLogStateFile(stateRoot, f.access.sourceId));
  expect(ledger?.pending).toBeNull();
  expect(ledger?.generations).toHaveLength(1);

  const again = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: f.driver,
    inspect: f.inspect,
  });
  expect(again.find((outcome) => outcome.sourceId === f.access.sourceId)).toMatchObject({
    status: 'rotated',
    generations: 2,
  });
});

/**
 * The state a node was found in: the rename happened, the writer never reopened, and the fresh file
 * already holds a record, so nothing may be renamed back. The rename is proven by the inode the
 * ledger holds, so the next run reopens and seals instead of waiting for an operator.
 */
test('a pending rotation whose rename is proven is finished by the next run', async () => {
  const f = await fixture(100);
  await writeFile(f.access.file, 'z'.repeat(60));
  const stateRoot = path.join(f.root, 'state');
  const failed = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: {
      reopenLogs: async () => {
        await writeFile(f.access.file, 'fresh\n');
        throw new Error('nginx refused to reopen');
      },
    },
    inspect: f.inspect,
  });
  expect(failed.find((outcome) => outcome.status === 'failed')).toMatchObject({
    detail: 'rotation-reopen-unverified:nginx refused to reopen; still pending',
  });
  const unverified: typeof inspectRouteLogWriters = async (input) => ({
    ...(await f.inspect(input)),
    status: 'unresolved',
    reasons: ['retired-generation-still-open'],
  });
  const reopenOnly = { reopenLogs: async () => {} };
  const stillOpen = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: reopenOnly,
    inspect: unverified,
  });
  expect(
    stillOpen.find((outcome) => outcome.sourceId === f.access.sourceId),
  ).toMatchObject({
    status: 'failed',
    detail: 'rotation-reopen-unverified:retired-generation-still-open; still pending',
  });

  const resumed = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: reopenOnly,
    inspect: f.inspect,
  });
  expect(resumed.find((outcome) => outcome.sourceId === f.access.sourceId)).toMatchObject(
    {
      status: 'resumed',
      bytes: 60,
      generations: 2,
    },
  );
  const ledger = await readOwnedLogState(ownedLogStateFile(stateRoot, f.access.sourceId));
  expect(ledger?.pending).toBeNull();
  expect(ledger?.generations.map((generation) => generation.sealed)).toEqual([
    true,
    false,
  ]);
  expect(await readFile(f.access.file, 'utf8')).toBe('fresh\n');
});

test('a pending action that proves less than a rename is left for reconciliation by digest', async () => {
  const f = await fixture(100);
  await writeFile(f.access.file, 'z'.repeat(60));
  const stateRoot = path.join(f.root, 'state');
  await initializeOwnedLogGenerations({
    stateRoot,
    source: f.access,
    configDigest: f.inventory.writerConfigSha256,
  });
  const ledgerFile = ownedLogStateFile(stateRoot, f.access.sourceId);
  const ledger = await readOwnedLogState(ledgerFile);
  if (!ledger) throw new Error('fixture ledger missing');
  await writeOwnedLogState(ledgerFile, {
    ...ledger,
    pending: {
      action: 'rotate',
      from: f.access.file,
      to: `${f.access.file}.epoch-0`,
      recordedAt: new Date().toISOString(),
    },
  });
  const outcomes = await rotateNodeRouteLogs({
    stateRoot,
    ownership: f.ownership,
    inventories: [f.inventory],
    driver: f.driver,
    inspect: f.inspect,
  });
  const pending = outcomes.find((outcome) => outcome.status === 'pending');
  expect(pending).toMatchObject({ action: 'rotate' });
  expect(pending && 'stateDigest' in pending ? pending.stateDigest : '').toMatch(
    /^[0-9a-f]{64}$/,
  );
  expect(f.reopened).toEqual([]);
});

/**
 * A reopen reaches every log the writer holds, so a neighbour's directory the writer cannot enter is
 * refused in its error log at every rotation. Each run makes every existing source reachable, rotated
 * or not.
 */
test('every existing source becomes reachable by its writer, below the limit too', async () => {
  const f = await fixture(1_048_576);
  const base = await tempRoot.under('/tmp', 'devkit-log-writer-search-');
  await chmod(base, 0o755);
  const logRoot = path.join(base, 'logs');
  const ownership = NodeRouteLoggingOwnershipSchema.parse({
    ...f.ownership,
    logRoot,
    writerUid: 65_534,
  });
  const sources = routeLogSources({
    identity,
    routeId: 'web',
    policy: {
      owner: 'node-owned',
      ordinary: { errorLevel: 'warn' },
      security: 'node-owned',
    },
    ownership,
  });
  const access = sources.find((source) => source.kind === 'access');
  if (!access) throw new Error('fixture has no access source');
  await mkdir(path.dirname(access.file), { recursive: true });
  await writeFile(access.file, 'small');
  await chmod(logRoot, 0o750);
  await chmod(path.dirname(access.file), 0o750);

  const outcomes = await rotateNodeRouteLogs({
    stateRoot: path.join(f.root, 'state'),
    ownership,
    inventories: [{ ...f.inventory, sources }],
    driver: f.driver,
    inspect: f.inspect,
  });

  expect(outcomes.find((outcome) => outcome.sourceId === access.sourceId)).toMatchObject({
    status: 'below-limit',
  });
  expect((await stat(logRoot)).mode & 0o7777).toBe(0o751);
  expect((await stat(path.dirname(access.file))).mode & 0o7777).toBe(0o751);
});
