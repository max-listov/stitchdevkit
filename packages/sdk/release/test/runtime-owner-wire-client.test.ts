import { describe, expect, test } from 'bun:test';
import { LOCAL_API_VERSION, type StreamItem, type WireFeed } from '@stitchwire/client';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import type { RuntimeOperation } from '../src/runtime/operation/operation-store.ts';
import {
  RuntimeRestartPreviewSchema,
  RuntimeTransitionPreviewSchema,
} from '../src/runtime/owner/owner-outcomes.ts';
import {
  RuntimeOwnerRefusalError,
  requireRuntimeOwnerDescriptorOperation,
} from '../src/runtime/owner/owner-refusal.ts';
import { createRuntimeOwnerWireClient } from '../src/runtime/wire/owner-wire-client.ts';

const OPERATION_ID = '80000000-0000-4000-8000-000000000008';
const REQUEST_ID = '90000000-0000-4000-8000-000000000009';
const RUN_ID = '70000000-0000-4000-8000-000000000007';

function operation(
  sequence: number,
  status: RuntimeOperation['status'],
): RuntimeOperation {
  return {
    schema: 'runtime-operation/v1',
    operationId: OPERATION_ID,
    requestId: REQUEST_ID,
    requestDigest: 'a'.repeat(64),
    planDigest: 'b'.repeat(64),
    definitionId: 'example-runtime',
    definitionRevision: 1,
    run: {
      schema: 'runtime-run/v1',
      runId: RUN_ID,
      definitionId: 'example-runtime',
      definitionRevision: 1,
      planDigest: 'b'.repeat(64),
      resources: [],
      createdAt: '2026-09-20T05:00:00.000Z',
    },
    status,
    sequence,
    phases: [],
    cancelRequested: false,
    createdAt: '2026-09-20T05:00:00.000Z',
    updatedAt: '2026-09-20T05:00:01.000Z',
  };
}

function frame(
  sequence: number,
  kind: 'snapshot' | 'change' | 'gap',
  status: RuntimeOperation['status'],
) {
  return {
    schema: 'runtime-operation-frame/v1',
    epoch: '60000000-0000-4000-8000-000000000006',
    sequence,
    kind,
    operation: operation(sequence, status),
  };
}

function block(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

type RuntimeOwnerTransport = Parameters<typeof createRuntimeOwnerWireClient>[0]['client'];

function fixture(input: {
  blocks?: readonly string[];
  waitWhenEmpty?: boolean;
  denied?: boolean;
  responses?: Readonly<Record<string, unknown>>;
  /** What the node answers with when it refuses the call itself. */
  httpRefusal?: { status: number; body: string };
}) {
  const unaryCalls: unknown[] = [];
  const streamCalls: unknown[] = [];
  let closed = 0;
  const transport: RuntimeOwnerTransport = {
    async invokeService(request) {
      unaryCalls.push(request);
      const traceId = request.traceId ?? crypto.randomUUID();
      if (input.denied)
        return {
          v: LOCAL_API_VERSION,
          traceId,
          outcome: {
            status: 'failure',
            code: 'denied',
            delivery: 'not-dispatched',
            retryAfterMs: null,
            transportCause: null,
            refusal: 'policy',
            detail: 'target is not granted',
          },
        };
      if (input.httpRefusal)
        return {
          v: LOCAL_API_VERSION,
          traceId,
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: input.httpRefusal.status,
            payload: input.httpRefusal.body,
          },
        };
      return {
        v: LOCAL_API_VERSION,
        traceId,
        outcome: {
          status: 'response',
          delivery: 'received',
          httpStatus: 200,
          payload: JSON.stringify(
            input.responses?.[request.operation] ?? {
              catalogRevision: 4,
              definitions: [],
            },
          ),
        },
      };
    },
    stream(request, options) {
      streamCalls.push(request);
      let index = 0;
      const done: IteratorResult<StreamItem> = { done: true, value: undefined };
      const feed: WireFeed<StreamItem> = {
        async next() {
          const value = input.blocks?.[index];
          index += 1;
          if (value === undefined) {
            if (!input.waitWhenEmpty) return done;
            return new Promise((resolve) => {
              if (options?.signal?.aborted) resolve(done);
              else
                options?.signal?.addEventListener('abort', () => resolve(done), {
                  once: true,
                });
            });
          }
          const data = new TextEncoder().encode(value);
          return {
            done: false,
            value: {
              kind: 'chunk',
              frame: {
                v: LOCAL_API_VERSION,
                streamId: '50000000-0000-4000-8000-000000000005',
                from: 'runtime-node',
                seq: index,
                channel: 'data',
                encoding: 'base64',
                data: Buffer.from(data).toString('base64'),
                bytes: data.byteLength,
                cursor: null,
              },
              data,
            },
          };
        },
        return: async () => done,
        close() {
          closed += 1;
        },
        [Symbol.asyncIterator]: () => feed,
      };
      options?.signal?.addEventListener('abort', () => feed.close(), { once: true });
      return feed;
    },
  };
  return {
    owner: createRuntimeOwnerWireClient({ client: transport, target: 'runtime-node' }),
    unaryCalls,
    streamCalls,
    closed: () => closed,
  };
}

async function collect<T>(frames: AsyncGenerator<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of frames) values.push(value);
  return values;
}

describe('runtime owner public Wire client', () => {
  test('search uses the descriptor operation and validates the typed result', async () => {
    const wired = fixture({});

    expect(await wired.owner.search('worker', REQUEST_ID)).toEqual({
      catalogRevision: 4,
      definitions: [],
    });
    expect(wired.unaryCalls).toHaveLength(1);
    expect(wired.unaryCalls[0]).toMatchObject({
      to: 'runtime-node',
      service: 'stitchdevkit.runtime-owner',
      operation: 'search',
      payload: JSON.stringify({ requestId: REQUEST_ID, query: 'worker' }),
    });
  });

  test('propose and transition preview/execute are typed public methods', async () => {
    const definition = RuntimeDefinitionSchema.parse({
      schema: 'runtime-definition/v1',
      id: 'example-runtime',
      revision: 1,
      label: 'Example runtime',
      actions: [
        {
          id: 'worker',
          target: {
            kind: 'process',
            checkoutRoot: '/srv/example',
            executable: '/usr/bin/example',
            args: [],
          },
          role: 'primary',
          ownership: 'owned',
          desired: 'running',
          readiness: { kind: 'none' },
          port: { kind: 'none' },
          envAllowlist: [],
          secretRefs: [],
          environmentBindings: [],
          endpoints: [],
        },
      ],
      edges: [],
      remoteDependencies: [],
      maxParallel: 1,
    });
    const preview = RuntimeTransitionPreviewSchema.parse({
      schema: 'runtime-transition-preview/v1',
      digest: 'c'.repeat(64),
      catalogRevision: 4,
      definitionId: definition.id,
      fromDefinitionRevision: 1,
      nextDefinitionRevision: 2,
      desired: 'stopped',
      plan: {
        schema: 'runtime-plan/v1',
        definitionId: definition.id,
        definitionRevision: 2,
        digest: 'd'.repeat(64),
        steps: [],
        remoteDependencies: [],
        maxParallel: 1,
      },
    });
    const restartPreview = RuntimeRestartPreviewSchema.parse({
      schema: 'runtime-restart-preview/v1',
      digest: 'e'.repeat(64),
      catalogRevision: 4,
      definitionId: definition.id,
      fromDefinitionRevision: 1,
      nextDefinitionRevision: 2,
      plan: {
        schema: 'runtime-plan/v1',
        definitionId: definition.id,
        definitionRevision: 2,
        digest: 'f'.repeat(64),
        steps: [],
        remoteDependencies: [],
        maxParallel: 1,
      },
    });
    const wired = fixture({
      responses: {
        propose: {
          schema: 'runtime-proposal/v1',
          id: '40000000-0000-4000-8000-000000000004',
          provenance: 'manual',
          confidence: 1,
          definition,
          status: 'review-only',
        },
        'transition-preview': { status: 'ok', preview },
        'transition-execute': { status: 'accepted', operation: operation(0, 'accepted') },
        'restart-preview': { status: 'ok', preview: restartPreview },
        'restart-execute': { status: 'accepted', operation: operation(0, 'accepted') },
      },
    });

    expect(
      await wired.owner.propose({
        schema: 'runtime-proposal/v1',
        provenance: 'manual',
        confidence: 1,
        definition,
      }),
    ).toMatchObject({ status: 'review-only' });
    expect(
      await wired.owner.previewTransition(definition.id, 4, 1, 'stopped', REQUEST_ID),
    ).toEqual({ status: 'ok', preview });
    expect(
      await wired.owner.executeTransition(
        definition.id,
        4,
        1,
        'stopped',
        preview.digest,
        REQUEST_ID,
      ),
    ).toMatchObject({ status: 'accepted' });
    expect(await wired.owner.previewRestart(definition.id, 4, 1, REQUEST_ID)).toEqual({
      status: 'ok',
      preview: restartPreview,
    });
    expect(
      await wired.owner.executeRestart(
        definition.id,
        4,
        1,
        restartPreview.digest,
        REQUEST_ID,
      ),
    ).toMatchObject({ status: 'accepted' });
    expect(wired.unaryCalls).toHaveLength(5);
    expect(wired.unaryCalls[0]).toMatchObject({ operation: 'propose' });
    expect(wired.unaryCalls[1]).toMatchObject({ operation: 'transition-preview' });
    expect(wired.unaryCalls[2]).toMatchObject({ operation: 'transition-execute' });
    expect(wired.unaryCalls[3]).toMatchObject({ operation: 'restart-preview' });
    expect(wired.unaryCalls[4]).toMatchObject({ operation: 'restart-execute' });
  });

  test('observe yields snapshot, change, gap and terminal operation state', async () => {
    const wired = fixture({
      blocks: [
        block({ type: 'data', data: frame(1, 'snapshot', 'accepted') }),
        block({ type: 'data', data: frame(2, 'change', 'running') }),
        block({ type: 'data', data: frame(3, 'gap', 'running') }),
        block({ type: 'data', data: frame(4, 'change', 'succeeded') }),
        block({ type: 'end' }),
      ],
    });

    const observed = wired.owner.observe(OPERATION_ID, {
      afterSequence: 0,
      requestId: REQUEST_ID,
    });
    const frames = await collect(observed.frames);

    expect(frames.map((entry) => entry.kind)).toEqual([
      'snapshot',
      'change',
      'gap',
      'change',
    ]);
    expect(frames.at(-1)?.operation.status).toBe('succeeded');
    expect(wired.streamCalls[0]).toMatchObject({
      to: 'runtime-node',
      source: {
        kind: 'service',
        service: 'stitchdevkit.runtime-owner',
        operation: 'observe',
        payload: JSON.stringify({
          requestId: REQUEST_ID,
          operationId: OPERATION_ID,
          afterSequence: 0,
        }),
      },
    });
  });

  test('rejects a truncated stream instead of treating it as terminal', async () => {
    const observed = fixture({
      blocks: [block({ type: 'data', data: frame(1, 'snapshot', 'running') })],
    }).owner.observe(OPERATION_ID);

    await expect(collect(observed.frames)).rejects.toThrow('truncated-before-end');
  });

  test('cancellation before and after opening releases the stream', async () => {
    const before = new AbortController();
    before.abort();
    const unopened = fixture({ waitWhenEmpty: true });
    expect(
      await collect(
        unopened.owner.observe(OPERATION_ID, { signal: before.signal }).frames,
      ),
    ).toEqual([]);
    expect(unopened.streamCalls).toEqual([]);

    const after = new AbortController();
    const opened = fixture({
      blocks: [block({ type: 'data', data: frame(1, 'snapshot', 'running') })],
      waitWhenEmpty: true,
    });
    const observation = opened.owner.observe(OPERATION_ID, { signal: after.signal });
    const first = await observation.frames.next();
    expect(first.value?.kind).toBe('snapshot');
    after.abort();
    expect((await observation.frames.next()).done).toBeTrue();
    expect(opened.closed()).toBe(1);
  });

  test('denied targets and missing descriptor operations remain explicit failures', async () => {
    await expect(fixture({ denied: true }).owner.list()).rejects.toThrow(
      'Wire service denied',
    );
    expect(() => requireRuntimeOwnerDescriptorOperation('observe', [])).toThrow(
      'runtime-owner-operation-undeclared:observe',
    );
  });
});

describe('what a consumer learns when the owner refuses the call', () => {
  test('a declared outcome and its reason survive the client', async () => {
    const refused = fixture({
      httpRefusal: {
        status: 404,
        body: JSON.stringify({
          status: 'not-found',
          reason: 'no runtime definition named no-such-definition',
        }),
      },
    });
    const error = await refused.owner.previewRestart('no-such-definition', 9, 1).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(RuntimeOwnerRefusalError);
    if (!(error instanceof RuntimeOwnerRefusalError)) throw new Error('expected refusal');
    expect(error.kind).toBe('runtime-owner-refusal');
    expect(error.operation).toBe('restart-preview');
    expect(error.status).toBe(404);
    expect(error.outcome).toBe('not-found');
    expect(error.reason).toBe('no runtime definition named no-such-definition');
  });

  test('a body that names no outcome still arrives as the owner wrote it', async () => {
    const refused = fixture({
      httpRefusal: { status: 403, body: 'target is not granted to this caller' },
    });
    const error = await refused.owner.previewRestart('web', 9, 1).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    if (!(error instanceof RuntimeOwnerRefusalError)) throw new Error('expected refusal');
    expect(error.status).toBe(403);
    expect(error.outcome).toBeNull();
    expect(error.reason).toBe('target is not granted to this caller');
  });

  test('a transport denial stays a different class from an owner refusal', async () => {
    const error = await fixture({ denied: true })
      .owner.list()
      .then(
        () => null,
        (thrown: unknown) => thrown,
      );
    expect(error).not.toBeInstanceOf(RuntimeOwnerRefusalError);
    expect(String(error)).toContain('Wire service denied');
  });
});

/*
 * The case that cost a consumer two live nodes. A node one wave ahead declared
 * `streams` on its process driver; the client, vendored one wave behind, parsed the
 * answer strictly and rejected all of it with "Unrecognized key". The panel showed
 * both nodes as unavailable with no state and no buttons, while both were
 * answering every request — and only the nodes carrying that driver disappeared,
 * so the version numbers looked innocent. Nodes and consumers upgrade on different
 * clocks by arrangement, so an additive field must cost the older reader that
 * field and nothing else.
 */
describe('a client one wave behind the node it reads', () => {
  const capabilities = (
    extra: Record<string, unknown>,
    driverExtra: Record<string, unknown>,
  ) => ({
    schema: 'runtime-owner-capabilities/v2',
    contractVersion: 3,
    nodeId: 'runtime-node',
    bootId: 'b'.repeat(64),
    drivers: [
      {
        target: 'systemd',
        operations: ['observe', 'start', 'stop'],
        readiness: ['adapter'],
        reason: null,
        ...driverExtra,
      },
    ],
    operations: [
      { id: 'restart', status: 'supported', targets: ['systemd'], reason: null },
    ],
    limits: { definitions: 64, actions: 16, parallel: 4 },
    ...extra,
  });

  test('an unknown field costs that field and not the node', async () => {
    const node = fixture({
      responses: {
        capabilities: capabilities(
          { somethingNewerAtTheTop: { anything: true } },
          { streamsFromTheFuture: ['out', 'err'] },
        ),
      },
    });
    const answer = await node.owner.capabilities();
    expect(answer.nodeId).toBe('runtime-node');
    expect(answer.externalClose).toBe(false);
    expect(answer.drivers[0]?.target).toBe('systemd');
    /* The field this client does not know is gone, and nothing else is. */
    expect(answer.drivers[0]).not.toHaveProperty('streamsFromTheFuture');
    expect(answer).not.toHaveProperty('somethingNewerAtTheTop');
    expect(answer.operations[0]?.id).toBe('restart');
  });

  test('a wrong value is still fatal, because that is corruption and not a version gap', async () => {
    const node = fixture({
      responses: {
        capabilities: capabilities(
          {},
          { readiness: ['a-readiness-that-does-not-exist'] },
        ),
      },
    });
    await expect(node.owner.capabilities()).rejects.toThrow();
  });

  test('the dropped keys are named, so a vanished capability is not read as a broken node', async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => {
      warnings.push(String(message));
    };
    try {
      const node = fixture({
        responses: {
          capabilities: capabilities({}, { streamsFromTheFuture: ['out'] }),
        },
      });
      await node.owner.capabilities();
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('drivers.streamsFromTheFuture');
    expect(warnings[0]).toContain('older than that node');
  });
});
