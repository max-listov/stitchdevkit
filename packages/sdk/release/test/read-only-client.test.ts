import { describe, expect, test } from 'bun:test';
import { NodeReleaseObservationPageSchema } from '../src/node/observation/release-contract.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';

const request = nodeReadRequest({ operation: 'node-targets-read' });

describe('read-only client surface', () => {
  test('owns the deadline when delivery never settles or returns late', async () => {
    let calls = 0;
    let deliveredSignal: AbortSignal | undefined;
    const never = createNodeReadOnlyClient({
      timeoutMs: 15,
      delivery: (_request, { signal }) => {
        calls += 1;
        deliveredSignal = signal;
        return new Promise(() => {});
      },
    });
    const started = performance.now();
    await expect(never.call(request)).resolves.toMatchObject({
      status: 'malformed',
      failure: { code: 'timeout' },
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(deliveredSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
    for (const reject of [false, true]) {
      const late = createNodeReadOnlyClient({
        timeoutMs: 10,
        delivery: async () => {
          // sleeps: a delivery later than the client timeout, so the late answer must be ignored.
          await Bun.sleep(35);
          if (reject) throw new Error('late refusal');
          return {
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'refused',
            reason: 'invalid-request',
          };
        },
      });
      await expect(late.call(request)).resolves.toMatchObject({
        status: 'malformed',
        failure: { code: 'timeout' },
      });
    }
    // sleeps: a quiet window: the late deliveries must not surface after the timeouts.
    await Bun.sleep(40);
  });

  test('pre-abort invokes no transport and mid-call abort settles a silent transport', async () => {
    let calls = 0;
    const controller = new AbortController();
    const client = createNodeReadOnlyClient({
      delivery: () => {
        calls += 1;
        return new Promise(() => {});
      },
    });
    controller.abort(new Error('caller stopped'));
    await expect(
      client.call(request, { signal: controller.signal }),
    ).resolves.toMatchObject({
      status: 'malformed',
      failure: { code: 'cancelled' },
    });
    expect(calls).toBe(0);
    const active = new AbortController();
    const pending = client.call(request, { signal: active.signal });
    // sleeps: lets the call reach its delivery before it is aborted.
    await Bun.sleep(1);
    active.abort();
    await expect(pending).resolves.toMatchObject({
      status: 'malformed',
      failure: { code: 'cancelled' },
    });
    expect(calls).toBe(1);
  });

  test('rejects non-finite and fractional budgets before transport admission', () => {
    for (const budget of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 0.5]) {
      expect(() =>
        createNodeReadOnlyClient({ delivery: async () => null, timeoutMs: budget }),
      ).toThrow('node-read-client-timeout-invalid');
      expect(() =>
        createNodeReadOnlyClient({
          delivery: async () => null,
          maxResponseBytes: budget,
        }),
      ).toThrow('node-read-client-response-limit-invalid');
      const delivery = Object.assign(async () => null, { maxResponseBytes: budget });
      expect(() => createNodeReadOnlyClient({ delivery })).toThrow(
        'node-read-client-response-limit-invalid',
      );
    }
  });

  test('accepts additive envelope fields and preserves unknown outcomes', async () => {
    const response = {
      schema: 'resident-node-read-response/v1',
      requestId: request.requestId,
      status: 'refused',
      reason: 'invalid-request',
      additive: { safe: true },
    };
    expect(readCompatibleResidentNodeResponse(response)).toEqual({
      status: 'supported',
      response: {
        schema: 'resident-node-read-response/v1',
        requestId: request.requestId,
        status: 'refused',
        reason: 'invalid-request',
        additive: { safe: true },
      },
    });
    expect(
      readCompatibleResidentNodeResponse({
        schema: 'resident-node-read-response/v1',
        requestId: request.requestId,
        status: 'deferred',
      }),
    ).toMatchObject({ status: 'unknown-outcome', outcome: 'deferred' });
    expect(
      readCompatibleResidentNodeResponse({
        schema: 'resident-node-read-response/v2',
        requestId: request.requestId,
        status: 'ok',
      }),
    ).toEqual({
      status: 'unsupported-version',
      requestId: request.requestId,
      schema: 'resident-node-read-response/v2',
    });
  });

  test('preserves compatible snapshot unknowns and rejects missing required facts', async () => {
    const snapshotRequest = nodeReadRequest({ operation: 'host-apps-snapshot' });
    const snapshot = {
      schema: 'host-apps-snapshot/v2',
      catalogRevision: 0,
      revisionSha256: 'a'.repeat(64),
      capturedAt: '2026-08-28T00:00:00.000Z',
      outcome: 'ok',
      rows: [],
      errors: [],
      additive: { retained: true },
    };
    const call = (result: unknown) =>
      createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: snapshotRequest.requestId,
          status: 'ok',
          operation: snapshotRequest.operation,
          result,
        }),
      }).call(snapshotRequest);

    await expect(call(snapshot)).resolves.toMatchObject({
      status: 'supported',
      response: { result: { additive: { retained: true } } },
    });
    await expect(call({ ...snapshot, outcome: 'future' })).resolves.toMatchObject({
      status: 'unknown-domain-value',
      operation: 'host-apps-snapshot',
      field: 'result.outcome',
      value: 'future',
      result: { rows: [], errors: [], additive: { retained: true } },
    });
    await expect(
      call({ ...snapshot, schema: 'host-apps-snapshot/v9' }),
    ).resolves.toMatchObject({
      status: 'unsupported-domain-version',
      operation: 'host-apps-snapshot',
      schema: 'host-apps-snapshot/v9',
      result: { rows: [], errors: [], additive: { retained: true } },
    });
    const { rows: _rows, ...missingRows } = snapshot;
    await expect(call(missingRows)).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-contract-invalid',
      failure: {
        category: 'contract',
        code: 'response-contract-invalid',
        path: 'result.rows',
        issue: 'invalid_type',
      },
    });
  });

  test('reports unsupported-domain-version for future node-dev-stands-read schemas', async () => {
    const devStandsRequest = nodeReadRequest({ operation: 'node-dev-stands-read' });
    const call = (result: unknown, operation: string = devStandsRequest.operation) =>
      createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: devStandsRequest.requestId,
          status: 'ok',
          operation,
          result,
        }),
      }).call(devStandsRequest);

    await expect(
      call({
        schema: 'node-dev-stands-read/v1',
        policyConfigured: true,
        autoParkEnabled: false,
        observedAt: '2026-11-24T00:00:00.000Z',
        stands: [],
        additive: { preserved: true },
      }),
    ).resolves.toMatchObject({
      status: 'supported',
      response: {
        operation: 'node-dev-stands-read',
        result: { schema: 'node-dev-stands-read/v1', additive: { preserved: true } },
      },
    });

    await expect(
      call({
        schema: 'node-dev-stands-read/v2',
        stands: [{ id: 'demo', state: 'hot' }],
      }),
    ).resolves.toEqual({
      status: 'unsupported-domain-version',
      requestId: devStandsRequest.requestId,
      operation: 'node-dev-stands-read',
      schema: 'node-dev-stands-read/v2',
      result: {
        schema: 'node-dev-stands-read/v2',
        stands: [{ id: 'demo', state: 'hot' }],
      },
    });

    await expect(call({ stands: [] })).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-contract-invalid',
      failure: {
        category: 'contract',
        code: 'response-contract-invalid',
        path: 'result.schema',
        issue: 'invalid_type',
      },
    });

    const snapshotRequest = nodeReadRequest({ operation: 'host-apps-snapshot' });
    await expect(
      createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: snapshotRequest.requestId,
          status: 'ok',
          operation: 'node-dev-stands-read',
          result: { schema: 'node-dev-stands-read/v2' },
        }),
      }).call(snapshotRequest),
    ).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-operation-mismatch',
      failure: { category: 'correlation', code: 'response-operation-mismatch' },
    });
  });

  /* «Update DevKit» is said only to a version that can exist; any other tag is a broken answer. */
  test('only a later vN of the domain is a future version, every other tag is malformed', async () => {
    const devStandsRequest = nodeReadRequest({ operation: 'node-dev-stands-read' });
    const devStands = (schema: string) =>
      createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: devStandsRequest.requestId,
          status: 'ok',
          operation: devStandsRequest.operation,
          result: { schema, stands: [] },
        }),
      }).call(devStandsRequest);
    for (const later of ['node-dev-stands-read/v2', 'node-dev-stands-read/v10']) {
      await expect(devStands(later)).resolves.toMatchObject({
        status: 'unsupported-domain-version',
        operation: 'node-dev-stands-read',
        schema: later,
      });
    }
    for (const broken of [
      'banana',
      'host-apps-snapshot/v2',
      'node-dev-stands-read/v0',
      'node-dev-stands-read/v01',
      'node-dev-stands-read/v1 ',
      ' node-dev-stands-read/v2',
      'node-dev-stands-read/v2.1',
      'node-dev-stands-read/',
    ]) {
      await expect(devStands(broken)).resolves.toMatchObject({
        status: 'malformed',
        detail: 'response-contract-invalid',
        failure: {
          category: 'contract',
          code: 'response-contract-invalid',
          path: 'result.schema',
          issue: 'invalid_value',
        },
      });
    }

    const snapshotRequest = nodeReadRequest({ operation: 'host-apps-snapshot' });
    const snapshot = (schema: string, conditional: boolean) => {
      const plain = {
        schema,
        catalogRevision: 0,
        revisionSha256: 'a'.repeat(64),
        capturedAt: '2026-08-28T00:00:00.000Z',
        outcome: 'ok',
        rows: [],
        errors: [],
      };
      return createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: snapshotRequest.requestId,
          status: 'ok',
          operation: snapshotRequest.operation,
          result: conditional
            ? {
                schema: 'host-apps-conditional-read/v1',
                status: 'full',
                revision: 'b'.repeat(64),
                observedAt: '2026-08-28T00:00:00.000Z',
                snapshot: plain,
              }
            : plain,
        }),
      }).call(snapshotRequest);
    };
    for (const conditional of [false, true]) {
      /* v4 is current, and v3 / v2 — older residents — are read beside it during rollout. */
      for (const current of [
        'host-apps-snapshot/v4',
        'host-apps-snapshot/v3',
        'host-apps-snapshot/v2',
      ])
        await expect(snapshot(current, conditional)).resolves.toMatchObject({
          status: 'supported',
          response: { status: 'ok', operation: 'host-apps-snapshot' },
        });
      await expect(snapshot('host-apps-snapshot/v5', conditional)).resolves.toMatchObject(
        {
          status: 'unsupported-domain-version',
          operation: 'host-apps-snapshot',
          schema: 'host-apps-snapshot/v5',
        },
      );
      for (const broken of [
        'host-apps-snapshot/v1',
        'node-dev-stands-read/v5',
        'host-apps-snapshot/v5 ',
      ]) {
        await expect(snapshot(broken, conditional)).resolves.toMatchObject({
          status: 'malformed',
          failure: {
            code: 'response-contract-invalid',
            path: conditional ? 'result.snapshot.schema' : 'result.schema',
            issue: 'invalid_value',
          },
        });
      }
    }
  });

  test('delivers an owner-resolved control to the consumer instead of refusing it', async () => {
    const observationRequest = nodeReadRequest({
      operation: 'node-release-observation-read',
      after: null,
      limit: 100,
    });
    const cursor = 'nro1_vs11-3e-a3c2rHxAmLM35B57DJJsiT_8sBcnbu6V_OY';
    const page = {
      schema: 'node-release-observation-page/v1',
      status: 'resolved-control',
      originalStatus: 'unavailable',
      reason: 'source-unavailable',
      identity: {
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
      },
      cursor,
      nextCursor: cursor,
      resolution: {
        kind: 'deployment-retired',
        receiptDigest: 'd'.repeat(64),
        completedAt: '2026-08-27T17:28:04.186Z',
        revision: 1,
      },
    };
    /* The owner publishes exactly this page; the client must carry what the owner may send. */
    expect(NodeReleaseObservationPageSchema.safeParse(page).success).toBe(true);
    const call = (result: unknown) =>
      createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: observationRequest.requestId,
          status: 'ok',
          operation: observationRequest.operation,
          result,
        }),
      }).call(observationRequest);
    await expect(call(page)).resolves.toMatchObject({
      status: 'supported',
      response: { result: { status: 'resolved-control', nextCursor: cursor } },
    });
    /* A resolution that would skip past its own control is still refused. */
    await expect(
      call({ ...page, nextCursor: 'nro1_vs11-3f-a3c2rHxAmLM35B57DJJsiT_8sBcnbu6V_OY' }),
    ).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-contract-invalid',
    });
  });

  test('correlates replies and bounds cancellation without retry', async () => {
    let calls = 0;
    const client = createNodeReadOnlyClient({
      timeoutMs: 25,
      delivery: async (_value, { signal }) => {
        calls += 1;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          });
        });
        return null;
      },
    });
    await expect(client.call(request)).resolves.toMatchObject({
      status: 'malformed',
      detail: 'delivery-unavailable',
      failure: { category: 'transport', code: 'timeout' },
    });
    expect(calls).toBe(1);

    const mismatched = createNodeReadOnlyClient({
      delivery: async () => ({
        schema: 'resident-node-read-response/v1',
        requestId: '11111111-1111-4111-8111-111111111111',
        status: 'refused',
        reason: 'invalid-request',
      }),
    });
    await expect(mismatched.call(request)).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-id-mismatch',
      failure: { category: 'correlation', code: 'response-id-mismatch' },
    });

    let crossOperationCalls = 0;
    const crossOperation = createNodeReadOnlyClient({
      delivery: async () => {
        crossOperationCalls += 1;
        return {
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: 'host-apps-snapshot',
          result: {
            schema: 'host-apps-snapshot/v2',
            catalogRevision: 0,
            revisionSha256: 'a'.repeat(64),
            capturedAt: '2026-08-28T00:00:00.000Z',
            outcome: 'ok',
            rows: [],
            errors: [],
          },
        };
      },
    });
    await expect(crossOperation.call(request)).resolves.toMatchObject({
      status: 'malformed',
      detail: 'response-operation-mismatch',
      failure: { category: 'correlation', code: 'response-operation-mismatch' },
    });
    expect(crossOperationCalls).toBe(1);

    expect(() =>
      createNodeReadOnlyClient({
        delivery: async () => null,
        maxResponseBytes: 1_048_577,
      }),
    ).toThrow('node-read-client-response-limit-exceeds-delivery');
  });

  test('keeps bounded delivery failure provenance for injected delivery', async () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        'transport' | 'framing' | 'limit',
        (
          | 'timeout'
          | 'cancelled'
          | 'source-unavailable'
          | 'response-oversized'
          | 'response-trailing-frame'
        ),
      ]
    > = [
      ['resident-node-read-response-oversized', 'limit', 'response-oversized'],
      [
        'resident-node-read-response-trailing-frame',
        'framing',
        'response-trailing-frame',
      ],
      ['resident read timed out', 'transport', 'timeout'],
      ['resident read cancelled', 'transport', 'cancelled'],
      ['resident read socket is unavailable', 'transport', 'source-unavailable'],
    ];
    for (const [message, category, code] of cases) {
      /* A failure from another generation of the package is told by its fields, not its class. */
      const client = createNodeReadOnlyClient({
        delivery: async () => {
          throw Object.assign(new Error(message), { category, code });
        },
      });
      await expect(client.call(request)).resolves.toMatchObject({
        status: 'malformed',
        failure: { category, code, causeName: 'Error' },
      });
      /* The same prose without the fields is no longer a classification. */
      const bare = createNodeReadOnlyClient({
        delivery: async () => {
          throw new Error(message);
        },
      });
      await expect(bare.call(request)).resolves.toMatchObject({
        status: 'malformed',
        failure: { category: 'transport', code: 'delivery-failed' },
      });
    }
  });
});
