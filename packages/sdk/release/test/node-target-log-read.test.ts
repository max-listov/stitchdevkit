import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import type {
  JournalJsonEntry,
  QueryTargetJournal,
} from '../src/node/logs/target-log-journal.ts';
import { readNodeTargetLog } from '../src/node/logs/target-log-read.ts';
import { readTargetLog } from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = 'a'.repeat(40);
const NOW_ISO = '2026-12-09T10:00:00.000Z';

async function createCatalogFixture(root: string, unit = 'shop-api.service') {
  const stateRoot = path.join(root, 'apps');
  await mkdir(stateRoot, { recursive: true });
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'primary',
          environment: 'production',
        },
        repositoryId: 'example/shop',
        releaseSha: SAMPLE_SHA,
        runtimeRoot: path.join(root, 'srv', 'shop'),
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { app: 'shop', process: 'api', log: { kind: 'journal' } },
          },
        ],
        routes: [],
        releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
        ownedSystemdTargets: [],
        registeredAt: NOW_ISO,
      },
    ],
  });
  await writeFile(catalogFile, `${JSON.stringify(catalog)}\n`);
  return catalogFile;
}

function makeFakeJournal(initial: JournalJsonEntry[]): {
  entries: JournalJsonEntry[];
  query: QueryTargetJournal;
} {
  const entries = [...initial];
  const query: QueryTargetJournal = async (req) => {
    if (req.cursor !== undefined) {
      const idx = entries.findIndex((entry) => entry.cursor === req.cursor);
      if (idx < 0) {
        // Real journalctl exits 0 returning oldest available entry when anchor cursor was rotated out.
        return {
          status: 'ok',
          entries: entries.slice(0, req.lines),
        };
      }
      if (req.reverse) {
        const start = Math.max(0, idx - req.lines + 1);
        return { status: 'ok', entries: entries.slice(start, idx + 1).reverse() };
      }
      return { status: 'ok', entries: entries.slice(idx, idx + req.lines) };
    }
    if (req.reverse) {
      return { status: 'ok', entries: entries.slice(-req.lines).reverse() };
    }
    return { status: 'ok', entries: entries.slice(0, req.lines) };
  };
  return { entries, query };
}

function entry(index: number, message: string): JournalJsonEntry {
  return {
    cursor: `s=0123456789abcdef;i=${index};b=boot1;m=${index * 1000};t=1796810400000000`,
    realtimeTimestampUsec: String(1_796_810_400_000_000 + index * 1_000_000),
    stream: index % 2 === 0 ? 'stdout' : 'stderr',
    priority: index % 2 === 0 ? 6 : 3,
    pid: 4242,
    message,
  };
}

describe('node-target-log-read stateless cursors, rotation, budgets and target isolation', () => {
  test('stateless cursor survives service restart, traverses older/newer, and detects rotation and unit rebind', async () => {
    const root = await tempRoot('devkit-target-log-');
    const catalogFile = await createCatalogFixture(root, 'shop-api.service');
    const fake = makeFakeJournal([
      entry(1, 'line-1'),
      entry(2, 'line-2'),
      entry(3, 'line-3'),
      entry(4, 'line-4'),
    ]);

    const buildClient = (targetCatalog: string) => {
      const handlers: ResidentNodeReadHandlers = {
        snapshot: async () => ({}),
        failures: async () => ({}),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        publications: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
        nodeTargetLog: (input, opts) =>
          readNodeTargetLog(input, {
            catalogFile: targetCatalog,
            queryJournal: fake.query,
            pollIntervalMs: 25,
            signal: opts?.signal,
          }),
      };
      const processRequest = createResidentNodeReadProcessor({ handlers });
      return {
        processRequest,
        client: createNodeReadOnlyClient({
          delivery: (req) => processRequest(null, req),
        }),
      };
    };

    const instance1 = buildClient(catalogFile);
    const selector = {
      deployment: {
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      role: 'api',
    };

    /* Tail last 2 lines -> lines 3 & 4 */
    const tail = await readTargetLog(instance1.client, {
      target: selector,
      from: 'tail',
      limit: 2,
    });
    expect(tail.status).toBe('ok');
    if (tail.status !== 'ok') return;
    expect(tail.data.status).toBe('lines');
    expect(tail.data.lines.map((l) => l.message)).toEqual(['line-3', 'line-4']);
    expect(tail.data.olderCursor?.startsWith('tl1_')).toBe(true);
    expect(tail.data.newerCursor?.startsWith('tl1_')).toBe(true);

    /* Simulate service restart (brand-new processor & client with zero shared memory). */
    const instance2 = buildClient(catalogFile);

    /* Walk older using stateless olderCursor from before restart -> lines 1 & 2 */
    const older = await readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.olderCursor ?? undefined,
      direction: 'older',
      limit: 2,
    });
    expect(older.status).toBe('ok');
    if (older.status === 'ok') {
      expect(older.data.status).toBe('lines');
      expect(older.data.lines.map((l) => l.message)).toEqual(['line-1', 'line-2']);
    }

    /* Append new entry while walking newer with waitMs after restart -> line 5 */
    const livePromise = readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.newerCursor ?? undefined,
      direction: 'newer',
      limit: 5,
      waitMs: 1_500,
    });
    await Promise.resolve();
    fake.entries.push(entry(5, 'line-5-live'));
    const newer = await livePromise;
    expect(newer.status).toBe('ok');
    if (newer.status === 'ok') {
      expect(newer.data.status).toBe('lines');
      expect(newer.data.lines.map((l) => l.message)).toEqual(['line-5-live']);
    }

    /* Rotate journal (drop entries 1..4 so olderCursor is gone) -> gap: journal-rotated! */
    fake.entries.splice(0, 4);
    const rotated = await readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.olderCursor ?? undefined,
      direction: 'newer',
      limit: 5,
    });
    expect(rotated.status).toBe('ok');
    if (rotated.status === 'ok') {
      expect(rotated.data.status).toBe('gap');
      expect(rotated.data.gap?.reason).toBe('journal-rotated');
    }

    /* Rebind the role to a different systemd unit -> gap: unit-rebound! */
    const reboundCatalog = await createCatalogFixture(root, 'shop-api-v2.service');
    const instance3 = buildClient(reboundCatalog);
    const rebound = await readTargetLog(instance3.client, {
      target: selector,
      cursor: tail.data.newerCursor ?? undefined,
      direction: 'newer',
    });
    expect(rebound.status).toBe('ok');
    if (rebound.status === 'ok') {
      expect(rebound.data.status).toBe('gap');
      expect(rebound.data.gap?.reason).toBe('unit-rebound');
    }

    /* Foreign undeclared unit -> not-found (never leaks arbitrary host logs!). */
    const foreign = await readTargetLog(instance2.client, {
      target: { unit: 'sshd.service' },
      from: 'tail',
    });
    expect(foreign.status).toBe('ok');
    if (foreign.status === 'ok') {
      expect(foreign.data.status).toBe('not-found');
      expect(foreign.data.lines).toEqual([]);
    }

    /* Unknown request field echoed in ignoredFields. */
    const withExtra = await instance2.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-target-log-read',
      target: { unit: 'sshd.service' },
      futureLogOption: 'yes',
    });
    expect(withExtra.status).toBe('ok');
    if (withExtra.status === 'ok' && withExtra.operation === 'node-target-log-read') {
      expect(withExtra.result.ignoredFields).toEqual(['futureLogOption']);
    }
  });

  test('enforces maxBytes budget with omittedBytes and single-line truncation', async () => {
    const root = await tempRoot('devkit-target-log-budget-');
    const catalogFile = await createCatalogFixture(root, 'shop-api.service');
    const fake = makeFakeJournal([
      entry(1, 'A'.repeat(40)),
      entry(2, 'B'.repeat(40)),
      entry(3, 'C'.repeat(40)),
    ]);

    /* Budget of 50 bytes keeps line 1 (40 B) and omits lines 2 & 3 (80 B). */
    const multi = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        from: 'head',
        limit: 10,
        maxBytes: 50,
      },
      { catalogFile, queryJournal: fake.query },
    );
    expect(multi.status).toBe('lines');
    expect(multi.lines).toHaveLength(1);
    expect(multi.lines[0]?.truncated).toBe(false);
    expect(multi.returnedBytes).toBe(40);
    expect(multi.omittedBytes).toBe(80);

    /* Budget of 10 bytes truncates even the first line and accounts dropped bytes in omittedBytes. */
    const singleTrunc = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        from: 'head',
        limit: 10,
        maxBytes: 10,
      },
      { catalogFile, queryJournal: fake.query },
    );
    expect(singleTrunc.status).toBe('lines');
    expect(singleTrunc.lines).toHaveLength(1);
    expect(singleTrunc.lines[0]?.truncated).toBe(true);
    expect(singleTrunc.returnedBytes).toBe(10);
    expect(singleTrunc.omittedBytes).toBe(110);
  });
});
