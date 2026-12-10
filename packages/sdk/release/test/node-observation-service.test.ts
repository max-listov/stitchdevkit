import { describe, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createServiceIngress, LOCAL_API_VERSION } from '@stitchwire/client';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import type {
  NodeReleaseLogReadResult,
  NodeReleaseReceiptReadResult,
} from '../src/node/observation/release-contract.ts';
import { createNodeObservationWireDelivery } from '../src/node/observation/wire-client.ts';
import type { NodePortMapV1 } from '../src/node/port-map-v1.ts';
import type { NodeDatabasesReadResult } from '../src/node/read/databases-read.ts';
import type { NodePlaneReadResult } from '../src/node/read/plane-read.ts';
import { nodeReadRequest } from '../src/node/read/read-only-client.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import type { NodePublicationRegistry } from '../src/node/release/publication-registry.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import type { NodeRoutesReadResult } from '../src/node/route/routes-read.ts';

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
/*
 * The routes answer is three facts, not the registry alone: which part of the nginx
 * tree the node was given, what it wrote, and what its deployments declared.
 */
const routesRead: NodeRoutesReadResult = {
  schema: 'node-routes-read/v1',
  router: { owns: false, includeRoot: null },
  registry: { schema: 'node-routes/v1', revision: 0, routes: [] },
  declared: [],
  notApplicable: [],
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

const receiptReference = `nrr1_${'a'.repeat(43)}`;
const logReference = `nrl1_${'b'.repeat(43)}`;
const logSlice: NodeReleaseLogReadResult = {
  schema: 'node-release-log-read/v1',
  status: 'unknown-reference',
};

const tempRoot = temporaryRoots();

async function post(
  socketPath: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const raw = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: response.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    request.once('error', reject);
    request.end(raw);
  });
}

function ingress(
  requestId: string,
  operation = 'node-targets-read',
  payload: unknown = { requestId },
  caller = 'reader',
) {
  return {
    v: 1,
    id: crypto.randomUUID(),
    caller,
    service: NODE_OBSERVATION_SERVICE,
    revision: NODE_OBSERVATION_REVISION,
    operation,
    payload: JSON.stringify(payload),
  };
}

describe('contract-derived node observation service', () => {
  test('derives every route and bound from the owner StitchKit contract', () => {
    const unary: { kind: 'unary' } = { kind: 'unary' };
    /*
     * An object for the same reason `unary` is one, and not a bare `const read =
     * 'read'`: the descriptor's `effect` is an enum in the client this package is
     * built against, and a widening literal placed in a mutable property becomes
     * `string` — exactly the widening that used to reach consumers. The
     * annotation that would stop it is what `noInferrableTypes` removes from a
     * primitive and leaves on an object.
     */
    const read: { effect: 'read' } = { effect: 'read' };
    expect(NODE_OBSERVATION_DESCRIPTOR).toEqual({
      service: 'stitchdevkit.node-observation',
      revision: '4',
      maxInflight: 16,
      operations: [
        ...[
          'host-apps-snapshot',
          'host-app-failure-read',
          'node-targets-read',
          'node-release-observation-read',
          'node-plane-read',
          'node-release-receipt-read',
          'node-ports-read',
          'node-routes-read',
          'node-databases-read',
          'node-publications-read',
          'node-execution-capability-read',
          'node-dev-stands-read',
          'node-traffic-switch-read',
        ].map((id) => ({
          id,
          path: `/v1/node-observation/${id}`,
          ...read,
          limits: {
            requestBytes: 65_536,
            responseBytes: 1_048_576,
            timeoutMs: 30_000,
          },
          response: unary,
        })),
        /*
         * The one stream, in the position the contract declares it, with the frame
         * bound as its response bound: there is no last byte to bound, so the
         * lifetime is what ends it — and the lifetime is the transport's ceiling,
         * not a number chosen here.
         */
        {
          id: 'worktree-observe',
          path: '/v1/node-observation/worktree-observe',
          ...read,
          limits: {
            requestBytes: 65_536,
            responseBytes: 262_144,
            timeoutMs: 30_000,
          },
          response: { kind: 'stream', lifetimeMs: 30_000 },
        },
        {
          id: 'node-release-log-read',
          path: '/v1/node-observation/node-release-log-read',
          ...read,
          limits: {
            requestBytes: 65_536,
            responseBytes: 1_048_576,
            timeoutMs: 30_000,
          },
          response: unary,
        },
        {
          id: 'node-release-live-log-read',
          path: '/v1/node-observation/node-release-live-log-read',
          ...read,
          limits: {
            requestBytes: 65_536,
            responseBytes: 1_048_576,
            timeoutMs: 30_000,
          },
          response: unary,
        },
        ...['node-snapshot-read', 'node-events-read', 'node-target-log-read'].map(
          (id) => ({
            id,
            path: `/v1/node-observation/${id}`,
            ...read,
            limits: {
              requestBytes: 65_536,
              responseBytes: 1_048_576,
              timeoutMs: 30_000,
            },
            response: unary,
          }),
        ),
      ],
    });
  });

  test('serves the generated operation path through the resident owner', async () => {
    const root = await tempRoot('devkit-node-observation-');
    let executions = 0;
    const service = await startResidentNodeReadService({
      socketPath: path.join(root, 'resident.sock'),
      httpSocketPath: path.join(root, 'observation.sock'),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({ events: [] }),
        targets: async () => {
          executions += 1;
          return { schema: 'node-targets-read/v1', revision: 0, deployments: [] };
        },
        observations: async () => ({ observations: [] }),
        plane: async () => plane,
        ports: async () => portMap,
        routes: async () => routesRead,
        databases: async () => databasesRead,
        publications: async () => publicationRegistry,
        receipt: async () => receipt,
        log: async () => logSlice,
      },
    });
    try {
      const requestId = '11111111-1111-4111-8111-111111111111';
      const response = await post(service.httpSocketPath, ingress(requestId));
      expect(response).toMatchObject({
        status: 200,
        body: {
          schema: 'resident-node-read-response/v1',
          requestId,
          status: 'ok',
          operation: 'node-targets-read',
        },
      });
      expect(executions).toBe(1);

      /*
       * Revision 1 is the migration, asserted from the outside: a caller still
       * speaking the set that had no plane, receipt or log read is refused
       * rather than served a shape it did not ask for.
       */
      const wrongRevision = await post(service.httpSocketPath, {
        ...ingress('21111111-1111-4111-8111-111111111111'),
        revision: '1',
      });
      expect(wrongRevision.status).toBe(400);
      expect(executions).toBe(1);

      /*
       * The revision immediately before this one is refused again, and this case is
       * the record of why it was not for two releases. A caller does not compose that
       * field — it comes from the suite it was built with — so when 0.96.0 moved the
       * descriptor to revision 4 the ingress refused a live consumer that had changed
       * nothing, HTTP 400 on three nodes. 0.96.1 accepted the previous revision for
       * the operations it knew; the acceptance came out once the wire owner had removed
       * the static binding and every caller was measured on the new descriptor, which
       * the agent enforces before a call ever reaches here.
       */
      const previousRevision = await post(service.httpSocketPath, {
        ...ingress('31111111-1111-4111-8111-111111111111'),
        revision: '3',
      });
      expect(previousRevision.status).toBe(400);
      expect(executions).toBe(1);
    } finally {
      await service.close();
    }
  });

  test('uses the published client service adapter without repeating service metadata', async () => {
    let observed: unknown = null;
    const client: Parameters<typeof createNodeObservationWireDelivery>[0]['client'] = {
      invokeService: async (call) => {
        observed = call;
        return {
          v: LOCAL_API_VERSION,
          traceId: call.traceId ?? crypto.randomUUID(),
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: 200,
            payload: JSON.stringify({
              schema: 'resident-node-read-response/v1',
              requestId: '31111111-1111-4111-8111-111111111111',
              status: 'ok',
              operation: 'node-targets-read',
              result: {
                schema: 'node-targets-read/v1',
                revision: 0,
                deployments: [],
              },
            }),
          },
        };
      },
      stream: () => {
        throw new Error('unary contract must not open a stream');
      },
    };
    const delivery = createNodeObservationWireDelivery({
      client,
      target: 'prod',
    });
    const response = ResidentNodeReadResponseSchema.parse(
      await delivery(
        {
          schema: 'resident-node-read-request/v1',
          requestId: '31111111-1111-4111-8111-111111111111',
          operation: 'node-targets-read',
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(response.status).toBe('ok');
    expect(observed).toEqual({
      traceId: expect.any(String),
      to: 'prod',
      service: 'stitchdevkit.node-observation',
      revision: '4',
      operation: 'node-targets-read',
      payload: JSON.stringify({
        requestId: '31111111-1111-4111-8111-111111111111',
      }),
      timeoutMs: 30_000,
    });
  });

  test('carries the SDK conditional baseline through the descriptor client', async () => {
    let observed:
      | Parameters<
          Parameters<
            typeof createNodeObservationWireDelivery
          >[0]['client']['invokeService']
        >[0]
      | null = null;
    const client: Parameters<typeof createNodeObservationWireDelivery>[0]['client'] = {
      invokeService: async (call) => {
        observed = call;
        return {
          v: LOCAL_API_VERSION,
          traceId: call.traceId ?? crypto.randomUUID(),
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: 200,
            payload: JSON.stringify({
              schema: 'resident-node-read-response/v1',
              requestId: request.requestId,
              status: 'ok',
              operation: 'node-plane-read',
              result: {
                schema: 'node-plane-conditional-read/v1',
                status: 'unchanged',
                revision: 'a'.repeat(64),
                observedAt: '2026-09-27T01:00:15.000Z',
              },
            }),
          },
        };
      },
      stream: () => {
        throw new Error('unary contract must not open a stream');
      },
    };
    const request = nodeReadRequest({
      operation: 'node-plane-read',
      knownRevision: 'a'.repeat(64),
    });
    const response = await createNodeObservationWireDelivery({
      client,
      target: 'prod',
    })(request, { signal: new AbortController().signal });

    expect(response).toMatchObject({
      status: 'ok',
      operation: 'node-plane-read',
      result: { status: 'unchanged', revision: 'a'.repeat(64) },
    });
    expect(observed).toMatchObject({
      to: 'prod',
      service: 'stitchdevkit.node-observation',
      revision: '4',
      operation: 'node-plane-read',
      payload: JSON.stringify({
        requestId: request.requestId,
        knownRevision: 'a'.repeat(64),
      }),
    });
  });
});

describe('conditional node-plane reads', () => {
  test('keeps legacy exact, compacts an unchanged fresh read and resets by caller and owner', async () => {
    const root = await tempRoot('devkit-node-plane-conditional-');
    let checkedAt = '2026-09-27T01:00:00.000Z';
    let version: string | null = '0.166.0';
    const currentPlane = (): NodePlaneReadResult => ({
      ...plane,
      version,
      engineFreshness: {
        schema: 'node-engine-freshness/v1',
        status: 'current',
        installedVersion: version,
        authorityVersion: version,
        authorityRevision: 302,
        authorityReleaseDigest: 'a'.repeat(64),
        checkedAt,
        detail: `${version} is current relative to authority ${version}`,
      },
    });
    const handlers = {
      snapshot: async () => ({}),
      failures: async () => ({ events: [] }),
      targets: async () => ({
        schema: 'node-targets-read/v1',
        revision: 0,
        deployments: [],
      }),
      observations: async () => ({ observations: [] }),
      plane: async () => currentPlane(),
      ports: async () => portMap,
      routes: async () => routesRead,
      databases: async () => databasesRead,
      publications: async () => publicationRegistry,
      receipt: async () => receipt,
      log: async () => logSlice,
    };
    const service = await startResidentNodeReadService({
      socketPath: path.join(root, 'resident.sock'),
      httpSocketPath: path.join(root, 'observation.sock'),
      handlers,
    });
    let firstRevision = '';
    try {
      const legacyId = crypto.randomUUID();
      const legacy = await post(
        service.httpSocketPath,
        ingress(legacyId, 'node-plane-read', { requestId: legacyId }),
      );
      expect(legacy.body).toMatchObject({ result: currentPlane() });

      const firstId = crypto.randomUUID();
      const first = await post(
        service.httpSocketPath,
        ingress(firstId, 'node-plane-read', {
          requestId: firstId,
          knownRevision: null,
        }),
      );
      expect(first.body).toMatchObject({
        result: {
          schema: 'node-plane-conditional-read/v1',
          status: 'full',
          plane: currentPlane(),
        },
      });
      const parsedFirst = ResidentNodeReadResponseSchema.parse(first.body);
      if (
        parsedFirst.status !== 'ok' ||
        parsedFirst.operation !== 'node-plane-read' ||
        parsedFirst.result.schema !== 'node-plane-conditional-read/v1'
      ) {
        throw new Error('conditional node-plane full response was not returned');
      }
      firstRevision = parsedFirst.result.revision;

      checkedAt = '2026-09-27T01:00:15.000Z';
      const unchangedId = crypto.randomUUID();
      const unchanged = await post(
        service.httpSocketPath,
        ingress(unchangedId, 'node-plane-read', {
          requestId: unchangedId,
          knownRevision: firstRevision,
        }),
      );
      expect(unchanged.body).toMatchObject({
        result: {
          schema: 'node-plane-conditional-read/v1',
          status: 'unchanged',
          revision: firstRevision,
        },
      });
      expect(Buffer.byteLength(JSON.stringify(unchanged.body))).toBeLessThan(
        Buffer.byteLength(JSON.stringify(first.body)) / 2,
      );

      version = '0.167.0';
      const changedId = crypto.randomUUID();
      const changed = await post(
        service.httpSocketPath,
        ingress(changedId, 'node-plane-read', {
          requestId: changedId,
          knownRevision: firstRevision,
        }),
      );
      expect(changed.body).toMatchObject({
        result: { status: 'full', plane: { version: '0.167.0' } },
      });

      const otherCallerId = crypto.randomUUID();
      const otherCaller = await post(
        service.httpSocketPath,
        ingress(
          otherCallerId,
          'node-plane-read',
          { requestId: otherCallerId, knownRevision: firstRevision },
          'another-reader',
        ),
      );
      expect(otherCaller.body).toMatchObject({ result: { status: 'full' } });
    } finally {
      await service.close();
    }

    const restarted = await startResidentNodeReadService({
      socketPath: path.join(root, 'resident-restarted.sock'),
      httpSocketPath: path.join(root, 'observation-restarted.sock'),
      handlers,
    });
    try {
      const requestId = crypto.randomUUID();
      const recovered = await post(
        restarted.httpSocketPath,
        ingress(requestId, 'node-plane-read', {
          requestId,
          knownRevision: firstRevision,
        }),
      );
      expect(recovered.body).toMatchObject({ result: { status: 'full' } });
    } finally {
      await restarted.close();
    }
  });
});

/**
 * The three reads a consumer previously had to reach by command.
 *
 * Each was already implemented on the owner — the plane manifest by the same
 * reader `node-surface-read` uses, receipts and logs by the observation
 * exporter — and none of them was on the contract, so a consumer that could
 * speak the service still needed command authorization on every node to
 * assemble one release screen. What is asserted here is the whole path a
 * consumer actually travels: the generated route, the typed request the client
 * builds, the operation echoed back, and the owner handler reached exactly once.
 */
describe('the contract serves the reads that needed a command', () => {
  const cases = [
    {
      operation: 'node-plane-read',
      request: () => nodeReadRequest({ operation: 'node-plane-read' }),
      expected: { schema: 'node-plane-read/v1', installed: 'absent' },
    },
    {
      operation: 'node-release-receipt-read',
      request: () =>
        nodeReadRequest({
          operation: 'node-release-receipt-read',
          reference: receiptReference,
        }),
      expected: { schema: 'node-release-receipt-read/v1', status: 'unknown-reference' },
    },
    {
      operation: 'node-release-log-read',
      request: () =>
        nodeReadRequest({
          operation: 'node-release-log-read',
          reference: logReference,
        }),
      expected: { schema: 'node-release-log-read/v1', status: 'unknown-reference' },
    },
    {
      operation: 'node-release-live-log-read',
      request: () =>
        nodeReadRequest({
          operation: 'node-release-live-log-read',
          reference: `rlf1_${'c'.repeat(43)}`,
        }),
      expected: {
        schema: 'node-release-log-follow/v1',
        status: 'denied',
        reference: `rlf1_${'c'.repeat(43)}`,
        reason: 'unknown-reference',
      },
    },
    {
      operation: 'node-ports-read',
      request: () => nodeReadRequest({ operation: 'node-ports-read' }),
      expected: { schema: 'node-port-map/v1' },
    },
    {
      operation: 'node-routes-read',
      request: () => nodeReadRequest({ operation: 'node-routes-read' }),
      expected: { schema: 'node-routes-read/v1' },
    },
    {
      operation: 'node-databases-read',
      request: () => nodeReadRequest({ operation: 'node-databases-read' }),
      expected: { schema: 'node-databases-read/v1' },
    },
    {
      operation: 'node-publications-read',
      request: () => nodeReadRequest({ operation: 'node-publications-read' }),
      expected: { schema: 'node-publications/v1' },
    },
  ];

  for (const subject of cases) {
    test(`${subject.operation} answers over the generated route`, async () => {
      const root = await tempRoot('devkit-node-observation-');
      const reached: string[] = [];
      const service = await startResidentNodeReadService({
        socketPath: path.join(root, 'resident.sock'),
        httpSocketPath: path.join(root, 'observation.sock'),
        handlers: {
          snapshot: async () => ({}),
          failures: async () => ({ events: [] }),
          targets: async () => ({
            schema: 'node-targets-read/v1',
            revision: 0,
            deployments: [],
          }),
          observations: async () => ({ observations: [] }),
          plane: async () => {
            reached.push('plane');
            return plane;
          },
          ports: async () => {
            reached.push('ports');
            return portMap;
          },
          routes: async () => {
            reached.push('routes');
            return routesRead;
          },
          databases: async () => {
            reached.push('databases');
            return databasesRead;
          },
          publications: async () => {
            reached.push('publications');
            return publicationRegistry;
          },
          receipt: async () => {
            reached.push('receipt');
            return receipt;
          },
          log: async () => {
            reached.push('log');
            return logSlice;
          },
          liveLog: async (request) => {
            reached.push('liveLog');
            return {
              schema: 'node-release-log-follow/v1',
              status: 'denied',
              reference: request.reference,
              reason: 'unknown-reference',
            };
          },
        },
      });
      try {
        /*
         * Built by the shipped client, so the request shape is the consumer's.
         * The envelope already carries the operation, so the payload does not
         * repeat it — the same two fields the shipped Wire delivery strips.
         */
        const request = subject.request();
        const { schema: _schema, operation: _operation, ...payload } = request;
        const response = await post(
          service.httpSocketPath,
          ingress(request.requestId, subject.operation, payload),
        );
        expect(response).toMatchObject({
          status: 200,
          body: {
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'ok',
            operation: subject.operation,
            result: subject.expected,
          },
        });
        /* One handler, once: no operation falls through to the observation read. */
        expect(reached).toHaveLength(1);
      } finally {
        await service.close();
      }
    });
  }

  /*
   * The consumer half. A client pinned to revision 1's operation set reads an
   * answer it has no branch for as `response-operation-mismatch`, so shipping
   * the owner side without teaching the reader would move the failure rather
   * than remove it.
   */
  test('the shipped reader understands the new operations rather than refusing them', () => {
    const answers: Array<{ operation: string; result: unknown }> = [
      { operation: 'node-plane-read', result: plane },
      {
        operation: 'node-plane-read',
        result: {
          schema: 'node-plane-conditional-read/v1',
          status: 'full',
          revision: 'a'.repeat(64),
          observedAt: '2026-09-27T01:00:00.000Z',
          plane,
        },
      },
      {
        operation: 'node-plane-read',
        result: {
          schema: 'node-plane-conditional-read/v1',
          status: 'unchanged',
          revision: 'a'.repeat(64),
          observedAt: '2026-09-27T01:00:15.000Z',
        },
      },
      { operation: 'node-release-receipt-read', result: receipt },
      { operation: 'node-release-log-read', result: logSlice },
      {
        operation: 'node-release-live-log-read',
        result: {
          schema: 'node-release-log-follow/v1',
          status: 'denied',
          reference: `rlf1_${'c'.repeat(43)}`,
          reason: 'unknown-reference',
        },
      },
      { operation: 'node-ports-read', result: portMap },
      { operation: 'node-routes-read', result: routesRead },
      { operation: 'node-databases-read', result: databasesRead },
      { operation: 'node-publications-read', result: publicationRegistry },
    ];
    for (const { operation, result } of answers) {
      const outcome = readCompatibleResidentNodeResponse({
        schema: 'resident-node-read-response/v1',
        requestId: '41111111-1111-4111-8111-111111111111',
        status: 'ok',
        operation,
        result,
      });
      expect(outcome.status).toBe('supported');
    }
  });
});

/**
 * One author for the operation set, asserted where it used to drift.
 *
 * The ingress envelope carried its own hand-written list of the four operations
 * revision 1 published. Adding three to the contract produced a service the
 * descriptor advertised, the owner implemented and the envelope rejected with a
 * bare 400 — no route name, no reason, and a 200 on the neighbouring operation
 * to make it look like the payload's fault. Whatever the envelope accepts is
 * now what the contract declares, and this is the assertion that says so.
 */
test('the ingress envelope accepts exactly the operations the contract declares', async () => {
  const declared = NODE_OBSERVATION_DESCRIPTOR.operations.map((entry) => entry.id);
  const door = createServiceIngress({
    descriptor: NODE_OBSERVATION_DESCRIPTOR,
    handler: () => new Response('{}'),
  });
  const envelope = async (operation: string) =>
    (
      await door(
        new Request(`http://ingress.invalid${NODE_OBSERVATION_INGRESS_PATH}`, {
          method: 'POST',
          body: JSON.stringify({
            v: 1,
            id: crypto.randomUUID(),
            caller: 'reader',
            service: NODE_OBSERVATION_SERVICE,
            revision: NODE_OBSERVATION_REVISION,
            operation,
            payload: '{}',
          }),
        }),
      )
    ).status === 200;

  /* The denominator: nineteen, not the four this list used to be frozen at. */
  expect(declared).toHaveLength(19);
  const refused: string[] = [];
  for (const operation of declared)
    if (!(await envelope(operation))) refused.push(operation);
  expect(refused).toEqual([]);
  /* And it is an allowlist, not an open string. */
  expect(await envelope('node-release-log-follow')).toBe(false);
});
