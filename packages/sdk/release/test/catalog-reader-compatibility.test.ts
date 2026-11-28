import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  withHostAppsCatalogLock,
  writeHostAppsCatalogUnderLock,
} from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import {
  assertCatalogReaderCompatible,
  proveCatalogReader,
  validatePendingCatalog,
} from '../src/read-only/catalog-reader-compatibility.ts';

const tempRoot = temporaryRoots();

async function fixture() {
  const root = await tempRoot('catalog-reader-');
  const catalogFile = path.join(root, 'catalog.json');
  const socketPath = path.join(root, 'reader.sock');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'fixture',
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeRoot: path.join(root, 'runtime'),
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit: 'fixture.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { cpuPercent: 200, memoryMb: 256 },
          },
        ],
        registeredAt: new Date().toISOString(),
      },
    ],
  });
  await writeFile(catalogFile, 'original catalog bytes');
  await writeFile(`${catalogFile}.reader.json`, JSON.stringify({ socketPath }));
  return { catalogFile, socketPath, catalog };
}

test('unavailable and incompatible readers refuse before catalog replacement and remove only the pending candidate', async () => {
  const { catalogFile, socketPath, catalog } = await fixture();
  const publish = () =>
    withHostAppsCatalogLock(catalogFile, () =>
      writeHostAppsCatalogUnderLock(catalogFile, catalog),
    );
  await expect(publish()).rejects.toThrow('catalog-reader-unavailable');
  expect(await readFile(catalogFile, 'utf8')).toBe('original catalog bytes');
  const server = createServer((socket) =>
    socket.once('data', (chunk) => {
      const request = ResidentNodeReadRequestSchema.parse(JSON.parse(chunk.toString()));
      socket.end(
        `${JSON.stringify({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'refused',
          reason: 'invalid-request',
        })}\n`,
      );
    }),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await expect(publish()).rejects.toThrow('catalog-reader-incompatible');
    expect(await readFile(catalogFile, 'utf8')).toBe('original catalog bytes');
    expect(await Bun.file(`${catalogFile}.pending`).exists()).toBe(false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('live reader validates CPU200 bytes, fences writers and refuses stale PID or changed candidate digest', async () => {
  const { catalogFile, socketPath, catalog } = await fixture();
  const server = createServer((socket) =>
    socket.once('data', (chunk) => {
      void (async () => {
        const request = ResidentNodeReadRequestSchema.parse(JSON.parse(chunk.toString()));
        if (request.operation !== 'catalog-reader-capability')
          throw new Error('unexpected operation');
        const candidateSha256 = request.candidateSha256
          ? await validatePendingCatalog(catalogFile, request.candidateSha256)
          : null;
        socket.end(
          `${JSON.stringify({
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'ok',
            operation: request.operation,
            result: { candidateSha256, pid: process.pid },
          })}\n`,
        );
      })().catch(() => socket.destroy());
    }),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    await proveCatalogReader(socketPath, process.pid);
    await expect(proveCatalogReader(socketPath, process.pid + 1)).rejects.toThrow(
      'catalog-reader-incompatible',
    );
    await withHostAppsCatalogLock(catalogFile, () =>
      assertCatalogReaderCompatible(catalogFile, JSON.stringify(catalog)),
    );
    expect(await readFile(catalogFile, 'utf8')).toBe('original catalog bytes');
    await withHostAppsCatalogLock(catalogFile, () =>
      writeHostAppsCatalogUnderLock(catalogFile, catalog),
    );
    await Promise.all(
      [1, 2].map(() =>
        withHostAppsCatalogLock(catalogFile, async () => {
          const current = HostAppsCatalogSchema.parse(
            JSON.parse(await readFile(catalogFile, 'utf8')),
          );
          await writeHostAppsCatalogUnderLock(catalogFile, {
            ...current,
            revision: current.revision + 1,
          });
        }),
      ),
    );
    expect(
      HostAppsCatalogSchema.parse(JSON.parse(await readFile(catalogFile, 'utf8')))
        .revision,
    ).toBe(3);
    await writeFile(`${catalogFile}.pending`, JSON.stringify(catalog));
    await expect(validatePendingCatalog(catalogFile, '0'.repeat(64))).rejects.toThrow(
      'catalog-candidate-changed',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('reader admission preserves CPU100 but refuses CPU200 until the reader accepts that shape', async () => {
  const { catalogFile, socketPath, catalog } = await fixture();
  let maximumCpu = 100;
  const server = createServer((socket) =>
    socket.once('data', (chunk) => {
      const request = ResidentNodeReadRequestSchema.parse(JSON.parse(chunk.toString()));
      void (async () => {
        if (request.operation !== 'catalog-reader-capability' || !request.candidateSha256)
          throw new Error('unexpected request');
        const candidateSha256 = await validatePendingCatalog(
          catalogFile,
          request.candidateSha256,
        );
        const candidate = HostAppsCatalogSchema.parse(
          JSON.parse(await readFile(`${catalogFile}.pending`, 'utf8')),
        );
        if (
          candidate.deployments.some((deployment) =>
            deployment.targets.some(
              (target) =>
                target.kind !== 'static' && target.resourceBudget.cpuPercent > maximumCpu,
            ),
          )
        )
          throw new Error('old-reader-cpu-ceiling');
        socket.end(
          `${JSON.stringify({ schema: 'resident-node-read-response/v1', requestId: request.requestId, status: 'ok', operation: request.operation, result: { candidateSha256, pid: process.pid } })}\n`,
        );
      })().catch(() =>
        socket.end(
          `${JSON.stringify({ schema: 'resident-node-read-response/v1', requestId: request.requestId, status: 'unavailable', reason: 'operation-failed' })}\n`,
        ),
      );
    }),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const cpu100 = {
    ...catalog,
    deployments: catalog.deployments.map((deployment) => ({
      ...deployment,
      targets: deployment.targets.map((target) =>
        target.kind === 'static'
          ? target
          : { ...target, resourceBudget: { ...target.resourceBudget, cpuPercent: 100 } },
      ),
    })),
  };
  const publish = (candidate: typeof catalog) =>
    withHostAppsCatalogLock(catalogFile, () =>
      writeHostAppsCatalogUnderLock(catalogFile, candidate),
    );
  try {
    await publish(cpu100);
    const before = await readFile(catalogFile, 'utf8');
    await expect(publish(catalog)).rejects.toThrow('catalog-reader-incompatible');
    expect(await readFile(catalogFile, 'utf8')).toBe(before);
    maximumCpu = 400;
    await publish(catalog);
    const published = HostAppsCatalogSchema.parse(
      JSON.parse(await readFile(catalogFile, 'utf8')),
    ).deployments[0]?.targets[0];
    expect(
      published?.kind === 'static' ? null : published?.resourceBudget.cpuPercent,
    ).toBe(200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
