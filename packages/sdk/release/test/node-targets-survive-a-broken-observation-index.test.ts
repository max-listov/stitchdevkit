import { expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { indexFile } from '../src/node/observation/release-identity.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { readNodeTargets } from '../src/node/read/targets-read.ts';

/*
 * What the node is supposed to be running is the catalog and the declared roots. The release
 * observation index only adds what it alone knows, so an index that cannot be read leaves the
 * desired state readable and says what is missing, instead of failing the whole answer.
 */

const tempRoot = temporaryRoots();

const running: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-worker',
  deploymentId: 'primary',
  environment: 'production',
};
const declared: ReleaseObservationIdentity = { ...running, projectId: 'example-next' };

async function node(index: string | null) {
  const root = await tempRoot('devkit-targets-index-');
  const owner = path.join(root, 'apps');
  const observation = path.join(root, 'node-release-observation');
  await mkdir(owner, { recursive: true });
  await mkdir(observation, { recursive: true });
  const catalogFile = path.join(owner, 'catalog.json');
  await writeFile(
    catalogFile,
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 3,
        deployments: [
          {
            identity: running,
            runtimeRoot: '/srv/example-worker',
            targets: [
              {
                id: 'api',
                kind: 'systemd',
                unit: 'example-worker.service',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: [],
                resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                operator: {
                  app: 'example-worker',
                  process: 'api',
                  log: { kind: 'journal' },
                },
              },
            ],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-08-24T00:00:00.000Z',
          },
        ],
      }),
    )}\n`,
  );
  await writeFile(
    path.join(owner, 'deployment-roots.json'),
    `${JSON.stringify({
      schema: 'deployment-roots/v1',
      revision: 1,
      deployments: [
        {
          identity: declared,
          runtimeRoot: '/srv/example-next',
          origin: 'declared',
          assignedAt: '2026-08-25T00:00:00.000Z',
        },
      ],
    })}\n`,
  );
  if (index !== null) await writeFile(path.join(observation, 'index.json'), index);
  return catalogFile;
}

/** Reads the targets with the service journal captured, so a test sees what the node logged. */
async function readLogged(...args: Parameters<typeof readNodeTargets>) {
  const journal = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const answer = await readNodeTargets(...args);
    return { answer, journal: journal.mock.calls.map((call) => String(call[0])) };
  } finally {
    journal.mockRestore();
  }
}

test('a broken observation index leaves the targets and the declared roots readable, and says the index was not read', async () => {
  for (const broken of ['{ not json', '{"schema":"something-else"}']) {
    const { answer, journal } = await readLogged(await node(broken));
    expect(answer.observation, broken).toMatchObject({
      status: 'unavailable',
      reason: 'observation-index-invalid',
    });
    expect(answer.observation?.detail, broken).toBeString();
    expect(journal).toEqual(['node-targets-observation-unavailable:']);
    expect(answer.revision).toBe(3);
    expect(
      answer.deployments.map((deployment) => [
        deployment.identity.projectId,
        deployment.targets.map((target) => target.id),
      ]),
    ).toEqual([
      ['example-next', []],
      ['example-worker', ['api']],
    ]);
  }
});

test('control: a node with no index yet has nothing missing, and the answer says nothing about it', async () => {
  const answer = await readNodeTargets(await node(null));
  expect(answer.observation).toBeUndefined();
  expect(answer.deployments.map((deployment) => deployment.identity.projectId)).toEqual([
    'example-next',
    'example-worker',
  ]);
});

test('an index that is not a regular file reads as unreadable, and one the node may not open as forbidden', async () => {
  const catalogFile = await node(null);
  const index = indexFile(
    path.join(path.dirname(path.dirname(catalogFile)), 'node-release-observation'),
  );
  await mkdir(index);
  const directory = await readLogged(catalogFile);
  expect(directory.answer.observation).toEqual({
    status: 'unavailable',
    reason: 'observation-index-unreadable',
    detail: 'Node release observation index is not a regular file',
  });
  const forbidden = await readLogged(
    catalogFile,
    {},
    {
      readObservationState: async () => {
        throw Object.assign(new Error('EACCES: permission denied, open index.json'), {
          code: 'EACCES',
        });
      },
    },
  );
  expect(forbidden.answer.observation).toEqual({
    status: 'unavailable',
    reason: 'observation-index-forbidden',
    detail: 'the index could not be read (EACCES)',
  });
  expect(forbidden.answer.deployments).toHaveLength(2);
});

test('a defect in the code that reads the index is thrown, not answered as an unavailable index', async () => {
  const catalogFile = await node(null);
  const journal = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(
      readNodeTargets(
        catalogFile,
        {},
        {
          readObservationState: async () => {
            throw new TypeError('state.records is not iterable');
          },
        },
      ),
    ).rejects.toThrow(TypeError);
    expect(journal).not.toHaveBeenCalled();
  } finally {
    journal.mockRestore();
  }
});

test('the tolerant reader keeps an unavailable index with a reason and a field it does not know', async () => {
  const { answer } = await readLogged(await node('{ not json'));
  const read = (observation: unknown) =>
    readCompatibleResidentNodeResponse({
      schema: 'resident-node-read-response/v1',
      requestId: randomUUID(),
      status: 'ok',
      operation: 'node-targets-read',
      result: { ...answer, observation },
    });
  const newer = {
    status: 'unavailable',
    reason: 'observation-index-from-the-future',
    detail: 'a reason this reader does not know',
    observedAt: '2026-12-08T00:00:00.000Z',
  };
  const compatible = read(newer);
  expect(compatible.status).toBe('supported');
  if (compatible.status !== 'supported' || compatible.response.status !== 'ok') return;
  expect(compatible.response.result).toMatchObject({ observation: newer });
  /* Control: the status set is closed, so an unknown status is not read as an unavailable index. */
  expect(read({ ...newer, status: 'unreadable' }).status).toBe('malformed');
});

test('a lineage, which is read from the index, reads as unavailable beside the targets', async () => {
  const { answer } = await readLogged(await node('{ not json'), {
    lineage: { after: null, limit: 10 },
  });
  expect(answer.observation?.reason).toBe('observation-index-invalid');
  expect(answer.lineage).toEqual({
    schema: 'node-identity-lineage-page/v1',
    status: 'unavailable',
    reason: 'evidence-unavailable',
  });
  expect(answer.deployments).toHaveLength(2);
});

test('through the resident exporter the index is parsed once, and again only when it changes', async () => {
  const catalogFile = await node(null);
  const stateRoot = path.join(
    path.dirname(path.dirname(catalogFile)),
    'node-release-observation',
  );
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  await exporter.reconcile();
  const index = indexFile(stateRoot);
  const indexBytes = await readFile(index);
  const codec = await loadOnDemand(() => import('../src/node/release/index-codec.ts'));
  const parse = spyOn(codec, 'parseObservationIndex');
  try {
    const cached = { readObservationState: exporter.readIndexState };
    const first = await readNodeTargets(catalogFile, {}, cached);
    const afterFirst = parse.mock.calls.length;
    for (let read = 0; read < 3; read += 1)
      expect(await readNodeTargets(catalogFile, {}, cached)).toEqual(first);
    expect(parse.mock.calls.length).toBe(afterFirst);
    /* Positive control: a rewritten index is parsed again, so the count above is not blind. */
    await writeFile(index, indexBytes);
    await utimes(index, new Date(), new Date(Date.now() + 60_000));
    expect(await readNodeTargets(catalogFile, {}, cached)).toEqual(first);
    expect(parse.mock.calls.length).toBeGreaterThan(afterFirst);
    /* A same-size rewrite in place with its `mtime` put back is still seen: `ctime` moved. */
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    await utimes(index, second, second);
    expect((await exporter.readIndexState()).state.duplicates).toBe(0);
    const rewritten = Buffer.from(
      (await readFile(index, 'utf8')).replace('"duplicates":0', '"duplicates":7'),
    );
    expect(rewritten.byteLength).toBe(indexBytes.byteLength);
    await writeFile(index, rewritten);
    await utimes(index, second, second);
    expect((await exporter.readIndexState()).state.duplicates).toBe(7);
    /* Without the exporter every read parses. */
    const before = parse.mock.calls.length;
    await readNodeTargets(catalogFile);
    expect(parse.mock.calls.length).toBeGreaterThan(before);
  } finally {
    parse.mockRestore();
  }
});
