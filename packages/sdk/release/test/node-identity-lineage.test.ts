import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import { digest } from '../src/node/observation/release-identity.ts';
import { NodeIdentityLineageReadInputSchema } from '../src/node/read/identity-lineage-contract.ts';
import { readNodeTargets } from '../src/node/read/targets-read.ts';

const tempRoot = temporaryRoots();
function identity(projectId: string) {
  return {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
}
function receipt(source: string, target: string, revision: number) {
  return HostAppsIdentityCutoverReceiptSchema.parse({
    schema: 'host-apps-identity-cutover-receipt/v1',
    requestId: randomUUID(),
    previewDigest: 'a'.repeat(64),
    committedAt: '2026-09-27T10:00:00.000Z',
    sourceIdentity: identity(source),
    targetIdentity: identity(target),
    targetRepositoryId: `example/${target}`,
    targetRuntimeRoot: `/srv/${target}`,
    targetReleaseSha: 'a'.repeat(40),
    catalogRevision: revision,
    rootRevision: revision,
    reservationRevision: revision,
    observationHistory: { sourceRuntimeRoot: `/srv/${source}`, throughCursor: null },
  });
}
async function fixture(
  receipts: ReturnType<typeof receipt>[],
  project = 'gamma',
  revision = 3,
) {
  const root = await tempRoot('identity-lineage-');
  const owner = path.join(root, 'apps');
  const directory = path.join(owner, 'identity-cutovers', 'receipts');
  await mkdir(directory, { recursive: true });
  const catalogFile = path.join(owner, 'catalog.json');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision,
    deployments: [
      {
        identity: identity(project),
        repositoryId: `example/${project}`,
        runtimeRoot: `/srv/${project}`,
        targets: [],
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: '2026-09-27T10:00:00.000Z',
      },
    ],
  });
  await writeFile(catalogFile, JSON.stringify(catalog));
  const store = async (value: ReturnType<typeof receipt>) =>
    writeFile(path.join(directory, `${value.requestId}.json`), JSON.stringify(value));
  for (const value of receipts) await store(value);
  const read = async (after: string | null = null, limit = 100) => {
    const result = await readNodeTargets(catalogFile, { lineage: { after, limit } });
    if (!result.lineage) throw new Error('missing requested lineage');
    return result.lineage;
  };
  return { root, catalog, catalogFile, directory, store, read };
}

test('only explicit cutovers join identities; pages and a fresh process retain receipt identity', async () => {
  const first = receipt('alpha', 'beta', 2);
  const second = receipt('beta', 'gamma', 3);
  const f = await fixture([second, first]);
  const normal = await readNodeTargets(f.catalogFile);
  expect('lineage' in normal).toBe(false);
  const page = await f.read(null, 1);
  if (page.status !== 'ok') throw new Error('expected lineage');
  expect(page.records).toEqual([
    {
      receiptId: first.requestId,
      receiptDigest: digest(first),
      sourceIdentity: first.sourceIdentity,
      targetIdentity: first.targetIdentity,
      currentIdentity: second.targetIdentity,
      committedAt: first.committedAt,
      catalogRevision: 2,
    },
  ]);
  expect(page.complete).toBe(false);
  const next = await f.read(page.nextCursor, 1);
  expect(next).toMatchObject({
    status: 'ok',
    complete: true,
    nextCursor: null,
    records: [{ receiptId: second.requestId }],
  });
  const child = await runProcess(
    [
      process.execPath,
      '-e',
      `import { readNodeTargets } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/node/read/targets-read.ts'))}; console.log(JSON.stringify((await readNodeTargets(${JSON.stringify(f.catalogFile)}, {lineage:{after:null,limit:1}})).lineage));`,
    ],
    process.cwd(),
  );
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual(page);
  await writeFile(f.catalogFile, JSON.stringify({ ...f.catalog, revision: 4 }));
  expect(await f.read(page.nextCursor)).toMatchObject({ status: 'stale-cursor' });
  const independent = await fixture([]);
  expect(await independent.read()).toMatchObject({
    status: 'ok',
    records: [],
    complete: true,
  });
});

test('foreign, future, preview-only and ambiguous evidence cannot create a transition', async () => {
  const proof = receipt('beta', 'gamma', 3);
  for (const candidate of [
    { ...proof, targetRuntimeRoot: '/srv/foreign' },
    { ...proof, targetRepositoryId: 'example/foreign' },
    { ...proof, catalogRevision: 4 },
  ]) {
    const f = await fixture([candidate]);
    expect(await f.read()).toMatchObject({ status: 'ok', records: [] });
  }
  const ambiguous = await fixture([proof, { ...proof, requestId: randomUUID() }]);
  expect(await ambiguous.read()).toMatchObject({
    status: 'unavailable',
    reason: 'ambiguous-lineage',
  });
  const preview = await fixture([]);
  await writeFile(path.join(preview.root, 'preview.json'), JSON.stringify(proof));
  expect(await preview.read()).toMatchObject({ status: 'ok', records: [] });
});

test('revision order permits identity names to be reused, without following a guessed old root', async () => {
  const first = receipt('alpha', 'beta', 2);
  const second = receipt('beta', 'alpha', 3);
  const third = receipt('alpha', 'beta', 4);
  const f = await fixture([first, second, third], 'beta', 4);
  const page = await f.read();
  if (page.status !== 'ok') throw new Error('expected lineage');
  expect(page.records.map((value) => value.receiptId)).toEqual([
    first.requestId,
    second.requestId,
    third.requestId,
  ]);
  const { observationHistory: _history, ...withoutHistory } = third;
  await f.store(withoutHistory);
  const partial = await f.read();
  if (partial.status !== 'ok') throw new Error('expected proven edge');
  expect(partial.records.map((value) => value.receiptId)).toEqual([third.requestId]);
});

test('disk and cursor limits fail closed and an ordinary reader does not read receipts', async () => {
  const proof = receipt('beta', 'gamma', 3);
  const f = await fixture([]);
  const target = path.join(f.directory, `${proof.requestId}.json`);
  await symlink(f.catalogFile, target);
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
  expect((await readNodeTargets(f.catalogFile)).revision).toBe(3);
  await rm(target);
  await writeFile(target, 'x'.repeat(65537));
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'limit-exceeded',
  });
  await writeFile(target, '{bad-json');
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
  for (const value of [
    { after: '../escape', limit: 1 },
    { after: null, limit: 101 },
    { after: null, limit: 0 },
    { after: null, limit: 1, root: '/srv' },
  ]) {
    expect(NodeIdentityLineageReadInputSchema.safeParse(value).success).toBe(false);
  }
});

test('a node without cutovers has no receipt directory; a symlink is not an empty history', async () => {
  const f = await fixture([]);
  await rm(f.directory, { recursive: true });
  expect(await f.read()).toMatchObject({ status: 'ok', records: [], complete: true });
  const foreign = path.join(f.root, 'foreign');
  await mkdir(foreign);
  await symlink(foreign, f.directory);
  expect(await f.read()).toMatchObject({
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
});
