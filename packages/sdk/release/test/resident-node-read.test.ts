import { describe, expect, test } from 'bun:test';
import { lstat, readFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { HostAppFailureEventSliceSchema } from '../src/host-apps/contract-events.ts';
import type {
  NodeReleaseLogReadResult,
  NodeReleaseReceiptReadResult,
} from '../src/node/observation/release-contract.ts';
import { NodeReleaseObservationPageSchema } from '../src/node/observation/release-contract.ts';
import type { NodePortMapV1 } from '../src/node/port-map-v1.ts';
import type { NodeDatabasesReadResult } from '../src/node/read/databases-read.ts';
import type { NodePlaneReadResult } from '../src/node/read/plane-read.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { NodeTargetsReadResultSchema } from '../src/node/read/targets-contract.ts';
import type { NodePublicationRegistry } from '../src/node/release/publication-registry.ts';
import {
  callResidentNodeRead,
  residentNodeReadRequest,
} from '../src/node/resident/node-read-client.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import type { NodeRouteRegistry } from '../src/node/route/registry.ts';
import { describeNodeExecutionCapability } from '../src/system/execution-capability.ts';

/* The four inventory reads revision 3 added, as their empty-but-real answers. */
/* What a reader that does not ask for `node-port-map/v2` is answered. */
const portMap: NodePortMapV1 = {
  schema: 'node-port-map/v1',
  range: { from: 41000, to: 41999 },
  deployments: [],
  occupants: [],
  notApplicable: [],
  quarantined: [],
  free: [41000],
};
const routeRegistry: NodeRouteRegistry = {
  schema: 'node-routes/v1',
  revision: 0,
  routes: [],
};
const databasesRead: NodeDatabasesReadResult = {
  schema: 'node-databases-read/v1',
  revision: 0,
  databases: [],
};
const publicationRegistry: NodePublicationRegistry = {
  schema: 'node-publications/v1',
  revision: 0,
  publications: [],
};

/*
 * The three reads revision 2 added, as the smallest answers that are real.
 *
 * `unknown-reference` is a genuine terminal answer from the exporter rather
 * than a placeholder: a node that has not taken in the release a caller names
 * says exactly this, and it is the shape a consumer has to handle first.
 */
const plane: NodePlaneReadResult = {
  schema: 'node-plane-read/v1',
  installed: 'absent',
  surface: {
    schema: 'node-surface/v1',
    major: 1,
    minor: 0,
    minimumMajor: 1,
  },
  version: null,
  engineFreshness: null,
  nodePlane: null,
  exports: {
    schema: 'node-export-inventory/v1',
    entries: [
      {
        command: 'node-release-observation-read',
        effect: 'read',
        path: '/usr/local/bin/node-release-observation-read',
        status: 'installed',
        target: null,
      },
    ],
    readCommands: ['node-release-observation-read'],
    mutatingCommands: [],
  },
};
const receipt: NodeReleaseReceiptReadResult = {
  schema: 'node-release-receipt-read/v1',
  status: 'unknown-reference',
};
const logSlice: NodeReleaseLogReadResult = {
  schema: 'node-release-log-read/v1',
  status: 'unknown-reference',
};

const tempRoot = temporaryRoots();

const READ_ONLY_CLIENT = path.resolve(
  import.meta.dir,
  '../src/node/read/read-only-client.ts',
);
const READ_ONLY_LOCAL = path.resolve(
  import.meta.dir,
  '../src/node/read/read-only-local.ts',
);

const snapshot = HostAppsSnapshotSchema.parse({
  schema: 'host-apps-snapshot/v3',
  catalogRevision: 0,
  revisionSha256: 'a'.repeat(64),
  capturedAt: '2026-08-26T00:00:00.000Z',
  outcome: 'ok',
  rows: [],
  errors: [],
});

const targets = NodeTargetsReadResultSchema.parse({
  schema: 'node-targets-read/v1',
  revision: 0,
  deployments: [],
});

const observations = NodeReleaseObservationPageSchema.parse({
  schema: 'node-release-observation-page/v1',
  status: 'ok',
  records: [],
  byteLength: 2,
  nextCursor: null,
});

const failures = HostAppFailureEventSliceSchema.parse({
  schema: 'host-app-failure-event-slice/v1',
  status: 'unavailable',
  reason: 'target-unavailable',
});

describe('resident node read service', () => {
  test('the local client applies an absolute deadline to partial replies and releases cancellation', async () => {
    const root = await tempRoot('devkit-resident-client-');
    const socketPath = path.join(root, 'partial.sock');
    const timers = new Set<Timer>();
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        const timer = setInterval(() => {
          if (!socket.destroyed) socket.write('{');
        }, 5);
        timers.add(timer);
        socket.once('close', () => {
          clearInterval(timer);
          timers.delete(timer);
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const request = residentNodeReadRequest({ operation: 'node-targets-read' });
    const startedAt = Date.now();
    await expect(
      callResidentNodeRead(request, { socketPath, timeoutMs: 35 }),
    ).rejects.toThrow('resident read timed out');
    expect(Date.now() - startedAt).toBeLessThan(250);

    const controller = new AbortController();
    const cancelled = callResidentNodeRead(request, {
      socketPath,
      timeoutMs: 1_000,
      signal: controller.signal,
    });
    // sleeps: lets the call reach the held handler before it is aborted.
    await Bun.sleep(10);
    controller.abort();
    await expect(cancelled).rejects.toThrow('resident read cancelled');

    const delivery = createLocalResidentNodeReadDelivery({ socketPath, timeoutMs: 35 });
    const compatible = createNodeReadOnlyClient({ delivery, timeoutMs: 100 });
    await expect(
      compatible.call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'transport', code: 'timeout' },
    });
    const compatibleController = new AbortController();
    const compatibleCancelled = compatible.call(
      nodeReadRequest({ operation: 'node-targets-read' }),
      { signal: compatibleController.signal },
    );
    // sleeps: lets the call reach the held handler before it is aborted.
    await Bun.sleep(10);
    compatibleController.abort();
    await expect(compatibleCancelled).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'transport', code: 'cancelled' },
    });
    for (const timer of timers) clearInterval(timer);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  test('the local client refuses oversized and EOF replies', async () => {
    const root = await tempRoot('devkit-resident-client-');
    const socketPath = path.join(root, 'invalid.sock');
    let calls = 0;
    const server = createServer((socket) => {
      socket.once('data', () => {
        calls += 1;
        if (calls === 1) socket.end('x'.repeat(200));
        else socket.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const request = residentNodeReadRequest({ operation: 'node-targets-read' });
    const boundedDelivery = createLocalResidentNodeReadDelivery({
      socketPath,
      maxResponseBytes: 100,
    });
    await expect(
      createNodeReadOnlyClient({
        delivery: boundedDelivery,
        maxResponseBytes: 100,
      }).call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'limit', code: 'response-oversized' },
    });
    await expect(callResidentNodeRead(request, { socketPath })).rejects.toThrow(
      'resident read ended without reply',
    );
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );

    const missingDelivery = createLocalResidentNodeReadDelivery({
      socketPath: path.join(root, 'missing.sock'),
    });
    await expect(
      createNodeReadOnlyClient({ delivery: missingDelivery }).call(
        nodeReadRequest({ operation: 'node-targets-read' }),
      ),
    ).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'transport', code: 'source-absent' },
    });

    /* An existing dead Unix socket (ECONNREFUSED) stays distinct from an absent path (ENOENT). */
    const deadSocketPath = path.join(root, 'dead.sock');
    const listener = spawnUnderTest(
      [
        process.execPath,
        '-e',
        'Bun.listen({ unix: process.argv[1], socket: { data() {} } }); setInterval(() => {}, 1000);',
        deadSocketPath,
      ],
      { cwd: root },
    );
    try {
      await until(async () => {
        try {
          return (await lstat(deadSocketPath)).isSocket();
        } catch {
          // tolerates: socket inode appears asynchronously after child Bun.listen binds it.
          return false;
        }
      });
      listener.kill('SIGKILL');
      await listener.exited;
    } finally {
      await stopProcessGroup(listener);
    }
    expect((await lstat(deadSocketPath)).isSocket()).toBe(true);
    const deadDelivery = createLocalResidentNodeReadDelivery({
      socketPath: deadSocketPath,
    });
    await expect(
      createNodeReadOnlyClient({ delivery: deadDelivery }).call(
        nodeReadRequest({ operation: 'node-targets-read' }),
      ),
    ).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'transport', code: 'source-unavailable' },
    });
  });

  /*
   * The close a stop signal runs (`node-read-run.ts`) removes the socket it bound, so a reader
   * meets a stopped resident exactly as it meets one never installed: the code says the socket
   * is not there, not why.
   */
  test('a resident stopped through its own close reads as source-absent', async () => {
    const root = await tempRoot('devkit-resident-stopped-');
    const socketPath = path.join(root, 'node-read.sock');
    const service = await startResidentNodeReadService({
      socketPath,
      auditFile: path.join(root, 'audit.jsonl'),
      handlers: {
        snapshot: async () => snapshot,
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    const read = () =>
      createNodeReadOnlyClient({
        delivery: createLocalResidentNodeReadDelivery({ socketPath }),
      }).call(nodeReadRequest({ operation: 'node-targets-read' }));
    try {
      await expect(read()).resolves.toMatchObject({ status: 'supported' });
    } finally {
      await service.close();
    }
    await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(read()).resolves.toMatchObject({
      status: 'malformed',
      failure: { category: 'transport', code: 'source-absent' },
    });
  });

  /* Root connects past every directory mode, so the refusal is asked of an account without it. */
  test('a socket the reader may not reach is a delivery failure, not absent or unavailable', async () => {
    const answer = await runUnprivileged(
      [
        "import { chmod, mkdir } from 'node:fs/promises';",
        "import { createServer } from 'node:net';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        `import { createNodeReadOnlyClient, nodeReadRequest } from ${JSON.stringify(READ_ONLY_CLIENT)};`,
        `import { createLocalResidentNodeReadDelivery } from ${JSON.stringify(READ_ONLY_LOCAL)};`,
        "const closed = path.join(os.tmpdir(), 'closed');",
        'await mkdir(closed, { mode: 0o700 });',
        "const socketPath = path.join(closed, 'node-read.sock');",
        'const server = createServer((socket) => socket.end());',
        'await new Promise((resolve) => server.listen(socketPath, resolve));',
        'await chmod(closed, 0o000);',
        'const read = await createNodeReadOnlyClient({',
        '  delivery: createLocalResidentNodeReadDelivery({ socketPath }),',
        "}).call(nodeReadRequest({ operation: 'node-targets-read' }));",
        'await chmod(closed, 0o700);',
        'await new Promise((resolve) => server.close(resolve));',
        'console.log(JSON.stringify(read));',
      ].join('\n'),
    );
    expect(answer).toMatchObject({
      status: 'malformed',
      detail: 'delivery-failed',
      failure: { category: 'transport', code: 'delivery-failed' },
    });
  }, 60_000);

  test('the local client rejects a same-id reply from another operation', async () => {
    const root = await tempRoot('devkit-resident-client-');
    const socketPath = path.join(root, 'cross-operation.sock');
    let calls = 0;
    const server = createServer((socket) => {
      socket.once('data', (raw) => {
        calls += 1;
        const request = ResidentNodeReadRequestSchema.parse(
          JSON.parse(raw.toString('utf8').trim()),
        );
        socket.end(
          `${JSON.stringify({
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'ok',
            operation: 'host-apps-snapshot',
            result: snapshot,
          })}\n`,
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await expect(
      callResidentNodeRead(residentNodeReadRequest({ operation: 'node-targets-read' }), {
        socketPath,
      }),
    ).rejects.toThrow('resident-node-read-response-operation-mismatch');
    expect(calls).toBe(1);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  test('the compatible local boundary preserves additions, exact framing and owner budgets', async () => {
    const root = await tempRoot('devkit-resident-client-');
    const socketPath = path.join(root, 'compatible.sock');
    let calls = 0;
    const server = createServer((socket) => {
      socket.once('data', (raw) => {
        calls += 1;
        const request = ResidentNodeReadRequestSchema.parse(
          JSON.parse(raw.toString('utf8').trim()),
        );
        const response = {
          schema: 'resident-node-read-response/v1',
          requestId:
            calls === 5 ? '11111111-1111-4111-8111-111111111111' : request.requestId,
          status: calls === 2 ? 'deferred' : 'ok',
          operation: calls === 6 ? 'host-apps-snapshot' : 'node-targets-read',
          result: calls === 6 ? snapshot : targets,
          future: calls === 4 ? 'x'.repeat(1_049_000) : { safe: true },
        };
        if (calls === 3) {
          socket.end(
            `${JSON.stringify({ ...response, schema: 'resident-node-read-response/v2' })}\n`,
          );
        } else if (calls === 4) {
          socket.end(`${JSON.stringify(response)}\n`);
        } else if (calls === 7) {
          socket.end(`${JSON.stringify(response)}\n{}\n`);
        } else {
          socket.end(`${JSON.stringify(response)}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const maxResponseBytes = 1_104_096;
    const delivery = createLocalResidentNodeReadDelivery({
      socketPath,
      timeoutMs: 1_000,
      maxResponseBytes,
    });
    const client = createNodeReadOnlyClient({ delivery, maxResponseBytes });

    const additive = await client.call(
      nodeReadRequest({ operation: 'node-targets-read' }),
    );
    expect(additive).toMatchObject({
      status: 'supported',
      response: { future: { safe: true } },
    });
    await expect(
      client.call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({ status: 'unknown-outcome', outcome: 'deferred' });
    await expect(
      client.call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({
      status: 'unsupported-version',
      schema: 'resident-node-read-response/v2',
    });
    const large = await client.call(nodeReadRequest({ operation: 'node-targets-read' }));
    expect(large.status).toBe('supported');
    if (large.status === 'supported') {
      expect(large.response.future).toHaveLength(1_049_000);
    }
    await expect(
      client.call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-id-mismatch',
      failure: { category: 'correlation', code: 'response-id-mismatch' },
    });
    await expect(
      client.call(nodeReadRequest({ operation: 'node-targets-read' })),
    ).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-operation-mismatch',
      failure: { category: 'correlation', code: 'response-operation-mismatch' },
    });
    const trailingRequest = nodeReadRequest({ operation: 'node-targets-read' });
    await expect(client.call(trailingRequest)).resolves.toMatchObject({
      status: 'malformed',
      detail: 'delivery-unavailable',
      failure: { category: 'framing', code: 'response-trailing-frame' },
    });
    expect(calls).toBe(7);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  test('a node states what it can do as a host through the resident read, without a project asking', async () => {
    const root = await tempRoot('devkit-resident-capability-');
    const socketPath = path.join(root, 'node-read.sock');
    const service = await startResidentNodeReadService({
      socketPath,
      auditFile: path.join(root, 'audit.jsonl'),
      handlers: {
        snapshot: async () => snapshot,
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        executionCapability: async () =>
          describeNodeExecutionCapability({
            host: { platform: 'linux', arch: 'x64', runtimeVersion: 'bun-1.4.2' },
            nodeBuildPolicy: true,
          }),
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    try {
      const answer = await callResidentNodeRead(
        residentNodeReadRequest({ operation: 'node-execution-capability-read' }),
        { socketPath },
      );
      expect(answer).toMatchObject({
        status: 'ok',
        operation: 'node-execution-capability-read',
        result: { schema: 'node-execution-capability/v1', nodeBuildPolicy: 'declared' },
      });
    } finally {
      await service.close();
    }
    /* A reader built without the handler answers a failed operation, not a lie. */
    const bare = await startResidentNodeReadService({
      socketPath: path.join(root, 'bare.sock'),
      auditFile: path.join(root, 'bare-audit.jsonl'),
      handlers: {
        snapshot: async () => snapshot,
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    try {
      expect(
        await callResidentNodeRead(
          residentNodeReadRequest({ operation: 'node-execution-capability-read' }),
          { socketPath: path.join(root, 'bare.sock') },
        ),
      ).toMatchObject({ status: 'unavailable', reason: 'operation-failed' });
    } finally {
      await bare.close();
    }
  });

  test('serves only typed operations and replays one opaque request id once', async () => {
    const root = await tempRoot('devkit-resident-read-');
    const socketPath = path.join(root, 'node-read.sock');
    const auditFile = path.join(root, 'audit.jsonl');
    let snapshots = 0;
    const service = await startResidentNodeReadService({
      socketPath,
      auditFile,
      handlers: {
        snapshot: async () => {
          snapshots += 1;
          return snapshot;
        },
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    try {
      await expect(
        startResidentNodeReadService({
          socketPath,
          auditFile,
          handlers: {
            snapshot: async () => snapshot,
            failures: async () => failures,
            targets: async () => targets,
            observations: async () => observations,
            plane: async () => plane,
            ports: async () => portMap,
            routes: async () => routeRegistry,
            databases: async () => databasesRead,
            publications: async () => publicationRegistry,
            receipt: async () => receipt,
            log: async () => logSlice,
          },
        }),
      ).rejects.toThrow('resident-node-read-service-already-running');
      const request = ResidentNodeReadRequestSchema.parse({
        schema: 'resident-node-read-request/v1',
        requestId: '11111111-1111-4111-8111-111111111111',
        operation: 'host-apps-snapshot',
      });
      const first = await callResidentNodeRead(request, { socketPath });
      const replay = await callResidentNodeRead(request, { socketPath });
      expect(first).toEqual(replay);
      expect(first).toMatchObject({
        status: 'ok',
        operation: 'host-apps-snapshot',
        result: { schema: 'host-apps-snapshot/v3' },
      });
      expect(snapshots).toBe(1);

      const fresh = await callResidentNodeRead(
        residentNodeReadRequest({ operation: 'host-apps-snapshot' }),
        { socketPath },
      );
      expect(fresh).toMatchObject({ status: 'ok', operation: 'host-apps-snapshot' });
      expect(snapshots).toBe(2);

      const failurePage = await callResidentNodeRead(
        residentNodeReadRequest({
          operation: 'host-app-failure-read',
          target: 'example/worker',
          after: null,
          limit: 25,
        }),
        { socketPath },
      );
      expect(failurePage).toMatchObject({
        status: 'ok',
        operation: 'host-app-failure-read',
        result: { status: 'unavailable', reason: 'target-unavailable' },
      });

      const conflict = await callResidentNodeRead(
        ResidentNodeReadRequestSchema.parse({
          schema: 'resident-node-read-request/v1',
          requestId: request.requestId,
          operation: 'node-targets-read',
        }),
        { socketPath },
      );
      expect(conflict).toMatchObject({
        status: 'refused',
        reason: 'request-id-conflict',
      });
      const audit = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(audit.map((record) => record.status)).toEqual([
        'ok',
        'replayed',
        'ok',
        'ok',
        'refused',
      ]);
    } finally {
      await service.close();
    }
  });

  test('bounds concurrency and has no caller-selected path or command field', async () => {
    expect(() =>
      ResidentNodeReadRequestSchema.parse({
        ...residentNodeReadRequest({ operation: 'node-targets-read' }),
        path: '/srv/foreign',
      }),
    ).toThrow();
    expect(() =>
      ResidentNodeReadRequestSchema.parse({
        ...residentNodeReadRequest({ operation: 'node-targets-read' }),
        command: 'cat',
      }),
    ).toThrow();

    let release: (() => void) | undefined;
    let snapshots = 0;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = createResidentNodeReadProcessor({
      handlers: {
        snapshot: async () => {
          snapshots += 1;
          await wait;
          return snapshot;
        },
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    const requests = Array.from({ length: 9 }, () =>
      processor(null, residentNodeReadRequest({ operation: 'host-apps-snapshot' })),
    );
    // sleeps: yields so every queued request reaches its handler before the hold is released.
    await Bun.sleep(0);
    release?.();
    const responses = await Promise.all(requests);
    expect(responses.filter((response) => response.status === 'ok')).toHaveLength(8);
    expect(responses.filter((response) => response.status === 'unavailable')).toEqual([
      expect.objectContaining({ reason: 'overloaded' }),
    ]);
    expect(snapshots).toBe(1);
    expect(processor.metrics()).toMatchObject({
      requests: 9,
      executions: 1,
      singleflightHits: 7,
      overloads: 1,
      activeRequests: 0,
      inFlightOperations: 0,
      retainedResponses: 8,
    });
  });

  test('closes within a bounded interval while a client holds an incomplete request', async () => {
    const root = await tempRoot('devkit-resident-stop-');
    const socketPath = path.join(root, 'node-read.sock');
    const service = await startResidentNodeReadService({
      socketPath,
      handlers: {
        snapshot: async () => snapshot,
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    const client = createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    client.write('{"schema":');
    const startedAt = Date.now();
    const clientClosed = new Promise<void>((resolve) => {
      client.once('close', resolve);
    });
    await Promise.race([
      Promise.all([service.close(), clientClosed]),
      // sleeps: the bound that fails the test when the service never closes.
      Bun.sleep(1_000).then(() => {
        throw new Error('resident-node-read-close-timeout');
      }),
    ]);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(client.destroyed).toBeTrue();
  });
});

/*
 * Cost could be grouped by operation and by nothing else, so `host-apps-snapshot`
 * at 209 ms a call could not be told from a consumer polling it in a loop — two
 * questions with two different owners, and neither answerable. The ingress journal
 * did name the caller, but under its own envelope id: measured on a live node, 37
 * resident records and 17 ingress records for the same window shared not one
 * identifier, so the two could not be joined.
 */
describe('a read that says who asked for it', () => {
  test('the caller is recorded when one arrived, and absent when none did', async () => {
    const records: { operation: string; caller: string | null }[] = [];
    const processor = createResidentNodeReadProcessor({
      handlers: {
        snapshot: async () => snapshot,
        failures: async () => failures,
        targets: async () => targets,
        observations: async () => observations,
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routeRegistry,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
      audit: async (record) => {
        records.push({ operation: record.operation, caller: record.caller });
      },
    });

    const named = await processor(
      'a-consumer',
      residentNodeReadRequest({ operation: 'host-apps-snapshot' }),
    );
    expect(named.status).toBe('ok');
    /* A call with no envelope — the local socket — names nobody. */
    const anonymous = await processor(
      null,
      residentNodeReadRequest({ operation: 'node-targets-read' }),
    );
    expect(anonymous.status).toBe('ok');

    expect(records).toEqual([
      { operation: 'host-apps-snapshot', caller: 'a-consumer' },
      /* Absence, not a blank: a blank would claim a name arrived and was empty. */
      { operation: 'node-targets-read', caller: null },
    ]);
  });
});
