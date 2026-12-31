import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type RuntimeAction,
  type RuntimeDefinition,
  RuntimeDefinitionSchema,
  type RuntimeObservedIdentity,
  RuntimeResourceSchema,
  type RuntimeTarget,
  RuntimeTargetSchema,
} from '../src/contract/runtime-owner.ts';
import { DeploymentReservationRegistrySchema } from '../src/deployment/reservation-contract.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  createDarwinApplicationAdapter,
  NSWORKSPACE_JXA,
} from '../src/runtime/driver/darwin-app.ts';
import { createIosSimulatorAdapter } from '../src/runtime/driver/ios-simulator.ts';
import { createDelegatedManagerAdapter } from '../src/runtime/driver/manager-adapter.ts';
import { createOpenTargetAdapter } from '../src/runtime/driver/open-adapter.ts';
import { readRuntimeLog } from '../src/runtime/logs/logs.ts';
import { createRuntimeOperationOwner } from '../src/runtime/operation/operation.ts';
import type { RuntimeEffectDriver } from '../src/runtime/operation/operation-driver.ts';
import { recoverRuntimeTransitions } from '../src/runtime/operation/transition-recovery.ts';
import { resolveInstalledRuntimeOpen } from '../src/runtime/owner/installed-owner.ts';
import { createRuntimeOwner } from '../src/runtime/owner/owner.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import {
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';
import { createRuntimeCatalog } from '../src/runtime/target/catalog.ts';
import {
  RuntimeEndpointBindingSchema,
  runtimeOpenChoice,
} from '../src/runtime/target/endpoints.ts';
import { createRuntimeEventHub } from '../src/runtime/target/events.ts';
import { createRuntimeExternalCloseOwner } from '../src/runtime/target/external-close.ts';
import {
  createRuntimePlan,
  type RuntimeCapability,
  type RuntimePlanObservation,
  runtimeTargetIdentity,
} from '../src/runtime/target/plan.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';
import {
  createMemoryRuntimeCatalogStore,
  createMemoryRuntimeOperationStore,
} from './fixtures/memory-stores.ts';

const tempRoot = temporaryRoots();

const capabilities: RuntimeCapability[] = [
  {
    target: 'systemd',
    operations: ['observe', 'start', 'stop'],
    readiness: ['adapter'],
    reason: null,
  },
  {
    target: 'process',
    operations: ['observe', 'start', 'stop'],
    readiness: ['none', 'tcp', 'http'],
    reason: null,
  },
  {
    target: 'macos-app',
    operations: ['observe', 'start', 'stop', 'focus'],
    readiness: ['none', 'adapter', 'http'],
    reason: null,
  },
];

function definition(overrides: Partial<RuntimeDefinition> = {}): RuntimeDefinition {
  return RuntimeDefinitionSchema.parse({
    schema: 'runtime-definition/v1',
    id: 'media-stack',
    revision: 1,
    label: 'Media stack',
    actions: [
      {
        id: 'server',
        target: {
          kind: 'systemd',
          domain: 'system',
          osUid: null,
          unit: 'jellyfin.service',
        },
        role: 'primary',
        ownership: 'owned',
        desired: 'running',
        readiness: { kind: 'adapter', state: 'active', timeoutMs: 10_000 },
      },
    ],
    edges: [],
    maxParallel: 4,
    ...overrides,
  });
}

function actionAt(value: RuntimeDefinition, index = 0): RuntimeAction {
  const action = value.actions[index];
  if (!action) throw new Error(`test runtime action ${index} is missing`);
  return action;
}

function requiredIdentity(value: {
  identity: RuntimeObservedIdentity | null;
}): RuntimeObservedIdentity {
  if (!value.identity) throw new Error('test runtime identity is missing');
  return value.identity;
}

async function terminal(
  owner: ReturnType<typeof createRuntimeOperationOwner>,
  operationId: string,
) {
  for (let index = 0; index < 100; index += 1) {
    const operation = await owner.lookup(operationId);
    if (operation && !['accepted', 'running'].includes(operation.status))
      return operation;
    // sleeps: the poll interval of a helper that waits for an operation to settle.
    await Bun.sleep(5);
  }
  throw new Error('operation did not settle');
}

async function postRuntime(socketPath: string, body: unknown) {
  const raw = JSON.stringify(body);
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: RUNTIME_OWNER_INGRESS_PATH,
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

describe('runtime owner', () => {
  test('node services need no synthetic repository or checkout and manager scopes remain distinct', () => {
    const parsed = definition();
    expect(parsed.actions[0]?.project).toBeUndefined();
    const first = actionAt(parsed).target;
    const second = RuntimeTargetSchema.parse({ ...first, domain: 'user', osUid: 1000 });
    expect(runtimeTargetIdentity(first)).not.toBe(runtimeTargetIdentity(second));
    expect(() =>
      RuntimeDefinitionSchema.parse({
        ...parsed,
        actions: [
          { ...parsed.actions[0], target: { ...first, domain: 'user', osUid: null } },
        ],
      }),
    ).toThrow();
  });

  test('catalog edits are optimistic and discovery stays review-only', async () => {
    const catalog = createRuntimeCatalog(createMemoryRuntimeCatalogStore());
    expect((await catalog.register(0, definition())).status).toBe('ok');
    expect((await catalog.update(0, definition({ revision: 2 }))).status).toBe(
      'stale-revision',
    );
    expect(
      (await catalog.update(1, definition({ revision: 2, label: 'Media v2' }))).status,
    ).toBe('ok');
    const proposal = await catalog.propose({
      schema: 'runtime-proposal/v1',
      provenance: 'package-script',
      confidence: 0.8,
      definition: definition({ id: 'suggested' }),
    });
    expect(proposal.status).toBe('review-only');
    expect((await catalog.describe('suggested')).definition).toBeNull();
    expect((await catalog.remove(3, 'media-stack', 1)).status).toBe('stale-revision');
    expect((await catalog.remove(3, 'media-stack', 2)).status).toBe('removed');
  });

  test('transition preview is side-effect free and one fresh execute commits intent once', async () => {
    const catalog = createRuntimeCatalog(createMemoryRuntimeCatalogStore());
    expect((await catalog.register(0, definition())).status).toBe('ok');
    let stopped = 0;
    const observedIdentity: RuntimeObservedIdentity = {
      nodeId: 'node-runtime',
      bootId: 'boot',
      targetIdentity: 'systemd:system:-:jellyfin.service',
      startToken: 'start-1',
      managerInvocation: null,
    };
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'running', identity: observedIdentity };
        },
        async start() {
          return { status: 'failed', identity: null, reason: 'not used' };
        },
        async stop() {
          stopped += 1;
          return { status: 'stopped', reason: null };
        },
      },
    });
    const owner = createRuntimeOwner({
      nodeId: 'node-runtime',
      bootId: 'boot',
      catalog,
      operations,
      events: createRuntimeEventHub(),
      capabilities,
      observe: async () =>
        new Map([
          [
            runtimeTargetIdentity(actionAt(definition()).target),
            { status: 'running', identity: observedIdentity },
          ],
        ]),
    });

    const preview = await owner.previewTransition({
      definitionId: 'media-stack',
      expectedCatalogRevision: 1,
      expectedDefinitionRevision: 1,
      desired: 'stopped',
    });
    if (preview.status !== 'ok')
      throw new Error(`expected transition preview: ${preview.reason}`);
    expect(await catalog.describe('media-stack')).toMatchObject({
      catalogRevision: 1,
      definition: { revision: 1, actions: [{ desired: 'running' }] },
    });

    const firstRequest = crypto.randomUUID();
    const secondRequest = crypto.randomUUID();
    const [first, stale] = await Promise.all([
      owner.executeTransition({
        requestId: firstRequest,
        definitionId: 'media-stack',
        expectedCatalogRevision: 1,
        expectedDefinitionRevision: 1,
        desired: 'stopped',
        expectedPreviewDigest: preview.preview.digest,
      }),
      owner.executeTransition({
        requestId: secondRequest,
        definitionId: 'media-stack',
        expectedCatalogRevision: 1,
        expectedDefinitionRevision: 1,
        desired: 'stopped',
        expectedPreviewDigest: preview.preview.digest,
      }),
    ]);
    expect(first.status).toBe('accepted');
    expect(stale.status).toBe('stale-definition');
    if (first.status !== 'accepted') throw new Error('expected accepted transition');
    const replay = await owner.executeTransition({
      requestId: firstRequest,
      definitionId: 'media-stack',
      expectedCatalogRevision: 1,
      expectedDefinitionRevision: 1,
      desired: 'stopped',
      expectedPreviewDigest: preview.preview.digest,
    });
    expect(replay.status).toBe('accepted');
    if (replay.status !== 'accepted') throw new Error('expected transition replay');
    expect(replay.operation.operationId).toBe(first.operation.operationId);
    expect(await catalog.describe('media-stack')).toMatchObject({
      catalogRevision: 2,
      definition: { revision: 2, actions: [{ desired: 'stopped' }] },
    });
    await terminal(operations, first.operation.operationId);
    expect(stopped).toBe(1);
  });

  test('restart is revision-bound, idempotent and preserves borrowed dependencies', async () => {
    const selected = definition({
      actions: [
        actionAt(definition()),
        {
          ...actionAt(definition()),
          id: 'shared-db',
          ownership: 'borrowed',
          target: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unit: 'postgresql.service',
          },
          port: { kind: 'fixed', port: 5432 },
          endpoints: [
            { id: 'postgres', binding: 'postgres', path: '/', exposure: 'localhost' },
          ],
        },
      ],
      edges: [
        {
          from: 'shared-db',
          to: 'server',
          condition: 'ready',
          requirement: 'required',
          timeoutMs: 10_000,
        },
      ],
    });
    const catalog = createRuntimeCatalog(createMemoryRuntimeCatalogStore());
    expect((await catalog.register(0, selected)).status).toBe('ok');
    const serverIdentity: RuntimeObservedIdentity = {
      nodeId: 'node-runtime',
      bootId: 'boot',
      targetIdentity: 'systemd:system:-:jellyfin.service',
      startToken: 'server-old',
      managerInvocation: null,
    };
    const sharedIdentity: RuntimeObservedIdentity = {
      nodeId: 'node-runtime',
      bootId: 'boot',
      targetIdentity: 'systemd:system:-:postgresql.service',
      startToken: 'shared-live',
      managerInvocation: null,
    };
    const observations = new Map<string, RuntimePlanObservation>([
      [
        runtimeTargetIdentity(actionAt(selected, 0).target),
        { status: 'running', identity: serverIdentity },
      ],
      [
        runtimeTargetIdentity(actionAt(selected, 1).target),
        { status: 'running', identity: sharedIdentity },
      ],
    ]);
    const effects: string[] = [];
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start({ action }) {
          effects.push(`start:${action.id}`);
          return {
            status: 'ready',
            identity: { ...serverIdentity, startToken: 'server-new' },
            reason: null,
          };
        },
        async stop({ action }) {
          effects.push(`stop:${action.id}`);
          return { status: 'stopped', reason: null };
        },
      },
    });
    const owner = createRuntimeOwner({
      nodeId: 'node-runtime',
      bootId: 'boot',
      catalog,
      operations,
      events: createRuntimeEventHub(),
      capabilities,
      observe: async () => observations,
      open: async ({ operationId, runId, resource, endpoint, viewer }) =>
        resolveInstalledRuntimeOpen({
          registry: DeploymentReservationRegistrySchema.parse({
            schema: 'deployment-reservations/v1',
            revision: 0,
            range: { from: 41000, to: 41999 },
            reservations: [],
            quarantined: [],
            occupants: [],
            runtimeLeases: [],
          }),
          exposureAddresses: { localhost: '127.0.0.1' },
          operationId,
          runId,
          resource,
          endpoint,
          viewer,
        }),
    });

    const preview = await owner.previewRestart({
      definitionId: selected.id,
      expectedCatalogRevision: 1,
      expectedDefinitionRevision: 1,
    });
    expect(await owner.capabilities()).toMatchObject({
      schema: 'runtime-owner-capabilities/v2',
      externalClose: false,
      contractVersion: 3,
      operations: [
        {
          id: 'open',
          status: 'supported',
          targets: ['macos-app', 'process', 'systemd'],
        },
        { id: 'logs', status: 'unsupported', targets: [] },
        { id: 'restart', status: 'supported' },
        { id: 'force', status: 'unsupported', targets: [] },
      ],
    });
    if (preview.status !== 'ok') throw new Error(preview.reason);
    expect(
      preview.preview.plan.steps.map(({ actionId, effect }) => [actionId, effect]),
    ).toEqual([
      ['shared-db', 'reuse'],
      ['server', 'restart'],
    ]);
    const requestId = crypto.randomUUID();
    const accepted = await owner.executeRestart({
      requestId,
      definitionId: selected.id,
      expectedCatalogRevision: 1,
      expectedDefinitionRevision: 1,
      expectedPreviewDigest: preview.preview.digest,
    });
    if (accepted.status !== 'accepted')
      throw new Error(`restart was not accepted: ${accepted.status}`);
    const completed = await terminal(operations, accepted.operation.operationId);
    expect(completed.status).toBe('succeeded');
    expect(
      completed.phases.find((phase) => phase.actionId === 'shared-db'),
    ).toMatchObject({
      phase: 'reused',
      identity: sharedIdentity,
    });
    expect(effects).toEqual(['stop:server', 'start:server']);
    const sharedEndpointUrl = `${['http:', '', '127.0.0.1:5432'].join('/')}/`;
    expect(
      await owner.open({
        operationId: completed.operationId,
        runId: completed.run.runId,
        actionId: 'shared-db',
        endpointId: 'postgres',
        viewer: 'copy',
      }),
    ).toMatchObject({
      status: 'ok',
      choice: { url: sharedEndpointUrl },
    });
    const replay = await owner.executeRestart({
      requestId,
      definitionId: selected.id,
      expectedCatalogRevision: 1,
      expectedDefinitionRevision: 1,
      expectedPreviewDigest: preview.preview.digest,
    });
    expect(replay).toMatchObject({
      status: 'accepted',
      operation: { operationId: accepted.operation.operationId },
    });
    expect(
      (
        await owner.executeRestart({
          requestId: crypto.randomUUID(),
          definitionId: selected.id,
          expectedCatalogRevision: 1,
          expectedDefinitionRevision: 1,
          expectedPreviewDigest: preview.preview.digest,
        })
      ).status,
    ).toBe('stale-definition');
  });

  test('an accepted transition resumes after a crash between operation and catalog writes', async () => {
    const catalog = createRuntimeCatalog(createMemoryRuntimeCatalogStore());
    expect((await catalog.register(0, definition())).status).toBe('ok');
    const identity: RuntimeObservedIdentity = {
      nodeId: 'node-runtime',
      bootId: 'boot',
      targetIdentity: 'systemd:system:-:jellyfin.service',
      startToken: 'start-1',
      managerInvocation: null,
    };
    const next = definition({
      revision: 2,
      actions: definition().actions.map((action) => ({
        ...action,
        desired: 'stopped',
      })),
    });
    const plan = createRuntimePlan({
      definition: next,
      capabilities,
      observed: new Map([
        [runtimeTargetIdentity(actionAt(next).target), { status: 'running', identity }],
      ]),
    });
    const store = createMemoryRuntimeOperationStore();
    const beforeCrash = createRuntimeOperationOwner({
      store,
      driver: {
        async observe() {
          return { status: 'running', identity };
        },
        async start() {
          return { status: 'failed', identity: null, reason: 'not used' };
        },
        async stop() {
          throw new Error('effect ran before recovered catalog intent');
        },
      },
    });
    const accepted = await beforeCrash.accept({
      requestId: crypto.randomUUID(),
      requestDigest: 'e'.repeat(64),
      definition: next,
      plan,
      deferExecution: true,
      catalogTransition: {
        expectedCatalogRevision: 1,
        fromDefinitionRevision: 1,
        previewDigest: 'e'.repeat(64),
      },
    });
    expect((await catalog.describe('media-stack')).definition?.revision).toBe(1);

    let stopped = 0;
    const recovered = createRuntimeOperationOwner({
      store,
      driver: {
        async observe() {
          return { status: 'running', identity };
        },
        async start() {
          return { status: 'failed', identity: null, reason: 'not used' };
        },
        async stop() {
          stopped += 1;
          return { status: 'stopped', reason: null };
        },
      },
    });
    await recoverRuntimeTransitions({ catalog, operations: recovered });
    expect(await catalog.describe('media-stack')).toMatchObject({
      catalogRevision: 2,
      definition: { revision: 2, actions: [{ desired: 'stopped' }] },
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') throw new Error('expected accepted operation');
    await terminal(recovered, accepted.operation.operationId);
    expect(stopped).toBe(1);
  });

  test('DAG planning is deterministic, bounded and rejects cycles before effects', () => {
    const graph = definition({
      actions: [
        ...definition().actions,
        {
          ...actionAt(definition()),
          id: 'api',
          target: {
            kind: 'process',
            checkoutRoot: '/srv/api',
            executable: '/usr/bin/api',
            args: [],
          },
          readiness: { kind: 'none' },
        },
        {
          ...actionAt(definition()),
          id: 'docs',
          target: {
            kind: 'process',
            checkoutRoot: '/srv/docs',
            executable: '/usr/bin/docs',
            args: [],
          },
          readiness: { kind: 'none' },
          ownership: 'borrowed',
        },
        {
          ...actionAt(definition()),
          id: 'web',
          target: {
            kind: 'process',
            checkoutRoot: '/srv/web',
            executable: '/usr/bin/web',
            args: [],
          },
          readiness: { kind: 'none' },
        },
      ],
      edges: [
        {
          from: 'server',
          to: 'api',
          condition: 'ready',
          requirement: 'required',
          timeoutMs: 1_000,
        },
        {
          from: 'server',
          to: 'docs',
          condition: 'ready',
          requirement: 'optional',
          timeoutMs: 1_000,
        },
        {
          from: 'api',
          to: 'web',
          condition: 'ready',
          requirement: 'required',
          timeoutMs: 1_000,
        },
        {
          from: 'docs',
          to: 'web',
          condition: 'completed',
          requirement: 'optional',
          timeoutMs: 1_000,
        },
      ],
      maxParallel: 2,
    });
    const plan = createRuntimePlan({ definition: graph, capabilities });
    expect(plan.steps.map((step) => [step.actionId, step.wave])).toEqual([
      ['server', 0],
      ['api', 1],
      ['docs', 1],
      ['web', 2],
    ]);
    expect(() =>
      createRuntimePlan({
        definition: definition({
          actions: graph.actions.slice(0, 2),
          edges: [
            {
              from: 'server',
              to: 'api',
              condition: 'ready',
              requirement: 'required',
              timeoutMs: 1_000,
            },
            {
              from: 'api',
              to: 'server',
              condition: 'ready',
              requirement: 'required',
              timeoutMs: 1_000,
            },
          ],
        }),
        capabilities,
      }),
    ).toThrow('cycle');
    expect(() =>
      RuntimeDefinitionSchema.parse({
        ...graph,
        edges: [
          {
            from: 'missing',
            to: 'web',
            condition: 'ready',
            requirement: 'required',
            timeoutMs: 1_000,
          },
        ],
      }),
    ).toThrow();
    const remote = definition({
      remoteDependencies: [
        {
          id: 'shared-db',
          nodeId: 'data-node',
          resourceId: 'postgres',
          condition: 'ready',
          requirement: 'required',
          timeoutMs: 1_000,
        },
      ],
    });
    const partitioned = createRuntimePlan({ definition: remote, capabilities });
    expect(partitioned.remoteDependencies).toEqual([
      {
        id: 'shared-db',
        nodeId: 'data-node',
        resourceId: 'postgres',
        requirement: 'required',
        status: 'blocked',
        observedIdentity: null,
        reason: 'remote readiness is unavailable',
      },
    ]);
    expect(partitioned.steps[0]?.effect).toBe('blocked');
    const ready = createRuntimePlan({
      definition: remote,
      capabilities,
      remoteObserved: new Map([
        ['shared-db', { status: 'ready', observedIdentity: 'data-node/boot-1/42' }],
      ]),
    });
    expect(ready.steps[0]?.effect).toBe('start');
  });

  test('accepted receipts are idempotent and required failure unwinds only newly owned resources', async () => {
    const calls: string[] = [];
    const driver: RuntimeEffectDriver = {
      async observe() {
        return { status: 'stopped', identity: null };
      },
      async start({ action }) {
        calls.push(`start:${action.id}`);
        if (action.id === 'web')
          return { status: 'failed', identity: null, reason: 'boom' };
        return {
          status: 'ready',
          identity: {
            nodeId: 'dev',
            bootId: 'boot',
            targetIdentity: action.id,
            startToken: `birth-${action.id}`,
            managerInvocation: null,
          },
          reason: null,
        };
      },
      async stop({ action }) {
        calls.push(`stop:${action.id}`);
        return { status: 'stopped', reason: null };
      },
    };
    const graph = definition({
      actions: [
        actionAt(definition()),
        {
          ...actionAt(definition()),
          id: 'web',
          target: {
            kind: 'process',
            checkoutRoot: '/srv/web',
            executable: '/usr/bin/web',
            args: [],
          },
          readiness: { kind: 'none' },
        },
      ],
      edges: [
        {
          from: 'server',
          to: 'web',
          condition: 'ready',
          requirement: 'required',
          timeoutMs: 1_000,
        },
      ],
    });
    const plan = createRuntimePlan({ definition: graph, capabilities });
    const store = createMemoryRuntimeOperationStore();
    const operations = createRuntimeOperationOwner({ store, driver });
    const requestId = crypto.randomUUID();
    const first = await operations.accept({ requestId, definition: graph, plan });
    const second = await operations.accept({ requestId, definition: graph, plan });
    expect(second.operation.operationId).toBe(first.operation.operationId);
    const result = await terminal(operations, first.operation.operationId);
    expect(result.status).toBe('failed');
    expect(calls).toEqual(['start:server', 'start:web', 'stop:server']);
    expect(await operations.recover(first.operation.operationId)).toEqual(result);
  });

  test('optional failure stays partial and independent actions obey maxParallel', async () => {
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const base = actionAt(definition());
    const child = (id: string): RuntimeAction => ({
      ...base,
      id,
      target: {
        kind: 'process',
        checkoutRoot: `/srv/${id}`,
        executable: `/usr/bin/${id}`,
        args: [],
      },
      readiness: { kind: 'none' },
    });
    const optionalEdges: RuntimeDefinition['edges'] = ['api', 'docs', 'web'].map(
      (to) => ({
        from: 'server',
        to,
        condition: 'ready',
        requirement: 'optional',
        timeoutMs: 1_000,
      }),
    );
    const graph = definition({
      actions: [base, child('api'), child('docs'), child('web')],
      edges: optionalEdges,
      maxParallel: 2,
    });
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start({ action }) {
          active += 1;
          peak = Math.max(peak, active);
          started.push(action.id);
          // sleeps: a runner that takes time, so concurrent actions overlap if they are not serialized.
          await Bun.sleep(5);
          active -= 1;
          if (action.id === 'docs')
            return { status: 'failed', identity: null, reason: 'optional' };
          return {
            status: 'ready',
            identity: {
              nodeId: 'dev',
              bootId: 'boot',
              targetIdentity: action.id,
              startToken: `birth-${action.id}`,
              managerInvocation: null,
            },
            reason: null,
          };
        },
        async stop() {
          throw new Error('optional failure must not unwind successful actions');
        },
      },
    });
    const accepted = await operations.accept({
      requestId: crypto.randomUUID(),
      definition: graph,
      plan: createRuntimePlan({ definition: graph, capabilities }),
    });
    const result = await terminal(operations, accepted.operation.operationId);
    expect(result.status).toBe('partial');
    expect(peak).toBe(2);
    expect(started).toEqual(['server', 'api', 'docs', 'web']);
    expect(result.phases.find((phase) => phase.actionId === 'docs')?.phase).toBe(
      'failed',
    );
    expect(result.phases.find((phase) => phase.actionId === 'web')?.phase).toBe('ready');
  });

  test('durable desired stopped uses the fresh manager identity and borrowed running resources are reused', async () => {
    const selected = definition({
      actions: [
        { ...actionAt(definition()), desired: 'stopped' },
        {
          ...actionAt(definition()),
          id: 'shared-db',
          ownership: 'borrowed',
          target: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unit: 'postgresql.service',
          },
        },
      ],
    });
    const serverIdentity = {
      nodeId: 'node',
      bootId: 'boot',
      targetIdentity: 'server',
      startToken: '42:one',
      managerInvocation: 'one',
    };
    const sharedIdentity = {
      nodeId: 'node',
      bootId: 'boot',
      targetIdentity: 'shared',
      startToken: '43:one',
      managerInvocation: 'one',
    };
    const observed = new Map<string, RuntimePlanObservation>([
      [
        runtimeTargetIdentity(actionAt(selected, 0).target),
        { status: 'running', identity: serverIdentity },
      ],
      [
        runtimeTargetIdentity(actionAt(selected, 1).target),
        { status: 'running', identity: sharedIdentity },
      ],
    ]);
    const plan = createRuntimePlan({ definition: selected, capabilities, observed });
    expect(
      plan.steps.map((step) => [step.actionId, step.effect, step.ownership]),
    ).toEqual([
      ['server', 'stop', 'borrowed'],
      ['shared-db', 'reuse', 'borrowed'],
    ]);
    const stopped: string[] = [];
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start() {
          throw new Error('running borrowed target must not be started');
        },
        async stop({ identity }) {
          stopped.push(identity.startToken);
          return { status: 'stopped', reason: null };
        },
      },
    });
    const accepted = await operations.accept({
      requestId: crypto.randomUUID(),
      definition: selected,
      plan,
    });
    expect((await terminal(operations, accepted.operation.operationId)).status).toBe(
      'succeeded',
    );
    expect(stopped).toEqual(['42:one']);
  });

  test('owner restart records an in-flight OS effect as unknown instead of replaying it', async () => {
    const store = createMemoryRuntimeOperationStore();
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operations = createRuntimeOperationOwner({
      store,
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start() {
          await wait;
          return { status: 'unknown', identity: null, reason: 'lost response' };
        },
        async stop() {
          return { status: 'stopped', reason: null };
        },
      },
    });
    const selected = definition();
    const accepted = await operations.accept({
      requestId: crypto.randomUUID(),
      definition: selected,
      plan: createRuntimePlan({ definition: selected, capabilities }),
    });
    // sleeps: lets the accepted operation start before it is recovered as unknown.
    await Bun.sleep(5);
    const recovered = await operations.recover(accepted.operation.operationId);
    expect(recovered?.status).toBe('unknown');
    expect(recovered?.phases[0]?.phase).toBe('unknown');
    release();
  });

  test('NSWorkspace adapter reuses singleton and birth-fences graceful quit', async () => {
    expect(NSWORKSPACE_JXA).toContain('NSWorkspace.sharedWorkspace');
    const commands: string[][] = [];
    let boot = 'boot-a';
    const adapter = createDarwinApplicationAdapter({
      nodeId: 'mac',
      bootId: async () => boot,
      command: hostCommandStub(async ({ args }) => {
        commands.push(args);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            status: 'reused',
            pid: 42,
            launchToken: '1000.5',
            bundleId: 'org.example.App',
            path: '/Applications/App.app',
          }),
        };
      }),
    });
    const target: Extract<RuntimeTarget, { kind: 'macos-app' }> = {
      kind: 'macos-app',
      bundleId: 'org.example.App',
      applicationPath: '/Applications/App.app',
      guiSessionUid: 501,
      supportsAdditionalInstances: false,
    };
    const action = actionAt(
      RuntimeDefinitionSchema.parse({
        ...definition(),
        actions: [{ ...definition().actions[0], target, readiness: { kind: 'none' } }],
      }),
    );
    const started = await adapter.start({
      action,
      target,
      definition: definition(),
      definitionId: 'media-stack',
      operationId: crypto.randomUUID(),
      actionId: 'server',
      signal: new AbortController().signal,
    });
    expect(started.status).toBe('reused');
    boot = 'boot-b';
    expect(
      (
        await adapter.stop({
          action,
          target,
          identity: requiredIdentity(started),
          force: false,
          signal: new AbortController().signal,
        })
      ).reason,
    ).toBe('stale-node-or-boot-identity');
    expect(commands).toHaveLength(1);
  });

  test('manager stop never disables policy and refuses a KeepAlive restart', async () => {
    const effects: string[] = [];
    let observation: 'running' | 'stopped' = 'running';
    const adapter = createDelegatedManagerAdapter({
      nodeId: 'node',
      bootId: async () => 'boot',
      identity: () => 'launchd:gui:501:media',
      observe: async () =>
        observation === 'running'
          ? { status: 'running', startToken: '42:3', invocation: '3', startedAt: null }
          : { status: 'stopped' },
      start: async () => {
        effects.push('kickstart');
        observation = 'running';
      },
      stop: async () => {
        effects.push('SIGTERM'); /* KeepAlive starts it again. */
      },
    });
    const target: Extract<RuntimeTarget, { kind: 'launchd' }> = {
      kind: 'launchd',
      domain: 'gui',
      osUid: 501,
      label: 'media',
    };
    const action = actionAt(
      RuntimeDefinitionSchema.parse({
        ...definition(),
        actions: [{ ...definition().actions[0], target }],
      }),
    );
    const running = await adapter.start({
      action,
      target,
      definition: definition(),
      definitionId: 'media-stack',
      operationId: crypto.randomUUID(),
      actionId: 'server',
      signal: new AbortController().signal,
    });
    const stopped = await adapter.stop({
      action,
      target,
      identity: requiredIdentity(running),
      force: false,
      signal: new AbortController().signal,
    });
    expect(stopped.status).toBe('failed');
    expect(stopped.reason).toContain('restart policy');
    expect(effects).toEqual(['SIGTERM']);
  });

  test('external close is one-shot, birth-fenced and never admits the target', async () => {
    const action = actionAt(definition());
    let birth = '42:old';
    const effects: string[] = [];
    const external = createRuntimeExternalCloseOwner({
      observe: async (observationId) =>
        observationId === 'observed-1'
          ? {
              targetId: 'media-stack',
              action,
              identity: {
                nodeId: 'node',
                bootId: 'boot',
                targetIdentity: 'systemd:system:-:jellyfin.service',
                startToken: birth,
                managerInvocation: 'invocation',
              },
            }
          : null,
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start() {
          return { status: 'failed', identity: null, reason: 'not used' };
        },
        async stop({ force }) {
          effects.push(force ? 'force' : 'graceful');
          return { status: 'stopped', reason: null };
        },
      },
    });
    const staleReview = await external.review('media-stack', 'observed-1');
    if (staleReview.status !== 'reviewed') throw new Error('expected intent');
    birth = '43:new';
    expect((await external.close(staleReview.intent.intentId, false)).status).toBe(
      'identity-changed',
    );
    const currentReview = await external.review('media-stack', 'observed-1');
    if (currentReview.status !== 'reviewed') throw new Error('expected intent');
    expect((await external.close(currentReview.intent.intentId, false)).status).toBe(
      'closed',
    );
    expect((await external.close(currentReview.intent.intentId, false)).status).toBe(
      'stale-intent',
    );
    expect(effects).toEqual(['graceful']);
  });

  test('runner parity keeps open fire-and-forget and iOS owns the app, not the shared Simulator', async () => {
    const opened: string[][] = [];
    const open = createOpenTargetAdapter({
      platform: 'darwin',
      command: hostCommandStub(async ({ args }) => {
        opened.push(args);
        return { exitCode: 0, stderr: '' };
      }),
    });
    const openTarget: Extract<RuntimeTarget, { kind: 'url-file' }> = {
      kind: 'url-file',
      value: 'https://example.invalid',
      viewer: 'browser',
    };
    const openAction = actionAt(
      RuntimeDefinitionSchema.parse({
        ...definition(),
        actions: [
          {
            ...definition().actions[0],
            target: openTarget,
            ownership: 'borrowed',
            readiness: { kind: 'none' },
          },
        ],
      }),
    );
    const openedResult = await open.start({
      action: openAction,
      target: openTarget,
      definition: definition(),
      definitionId: 'media-stack',
      operationId: crypto.randomUUID(),
      actionId: 'server',
      signal: new AbortController().signal,
    });
    expect(openedResult.status).toBe('ready');
    expect(
      (
        await open.stop({
          action: openAction,
          target: openTarget,
          identity: {
            nodeId: 'node',
            bootId: 'boot',
            targetIdentity: 'open',
            startToken: 'one',
            managerInvocation: null,
          },
          force: false,
          signal: new AbortController().signal,
        })
      ).status,
    ).toBe('stopped');
    expect(opened).toHaveLength(1);

    const iosCommands: string[][] = [];
    const ios = createIosSimulatorAdapter({
      nodeId: 'mac',
      bootId: async () => 'boot',
      command: hostCommandStub(async ({ args }) => {
        iosCommands.push(args);
        if (args.some((entry) => entry.endsWith('/launchctl')))
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'UIKitApplication:org.example.App[abc] { pid = 123 }',
          };
        if (args.includes('lstart='))
          return { exitCode: 0, stderr: '', stdout: 'Mon Sep 20 08:00:00 2026' };
        return {
          exitCode: 0,
          stderr: '',
          stdout: args.includes('launch') ? 'org.example.App: 123' : '',
        };
      }),
    });
    const iosTarget: Extract<RuntimeTarget, { kind: 'ios-expo' }> = {
      kind: 'ios-expo',
      projectRoot: '/src/app',
      simulatorUdid: 'SIM-1',
      bundleId: 'org.example.App',
      expo: false,
      applicationBundlePath: '/tmp/App.app',
    };
    const iosAction = actionAt(
      RuntimeDefinitionSchema.parse({
        ...definition(),
        actions: [
          {
            ...definition().actions[0],
            target: iosTarget,
            readiness: { kind: 'adapter', state: 'running', timeoutMs: 10_000 },
          },
        ],
      }),
    );
    const iosStarted = await ios.start({
      action: iosAction,
      target: iosTarget,
      definition: definition(),
      definitionId: 'media-stack',
      operationId: crypto.randomUUID(),
      actionId: 'server',
      signal: new AbortController().signal,
    });
    expect(iosStarted.status).toBe('ready');
    expect(
      (
        await ios.stop({
          action: iosAction,
          target: iosTarget,
          identity: requiredIdentity(iosStarted),
          force: false,
          signal: new AbortController().signal,
        })
      ).status,
    ).toBe('stopped');
    expect(iosCommands.some((args) => args.includes('shutdown'))).toBeFalse();
  });

  test('named endpoints stay bound to the exact run, lease and declared host', () => {
    const runId = crypto.randomUUID();
    const leaseId = crypto.randomUUID();
    const binding = RuntimeEndpointBindingSchema.parse({
      runId,
      actionId: 'api',
      endpointId: 'http',
      leaseId,
      host: 'api.example.invalid',
      port: 41_000,
      path: '/health',
      exposure: 'tailnet',
    });
    expect(
      runtimeOpenChoice({
        binding,
        expectedRunId: runId,
        expectedLeaseId: leaseId,
        viewer: 'browser',
        allowedHosts: new Set(['api.example.invalid']),
      }).url,
    ).toBe('http://api.example.invalid:41000/health');
    expect(() =>
      runtimeOpenChoice({
        binding,
        expectedRunId: crypto.randomUUID(),
        expectedLeaseId: leaseId,
        viewer: 'browser',
        allowedHosts: new Set(['api.tailnet.test']),
      }),
    ).toThrow('run-mismatch');
    expect(() =>
      runtimeOpenChoice({
        binding,
        expectedRunId: runId,
        expectedLeaseId: crypto.randomUUID(),
        viewer: 'browser',
        allowedHosts: new Set(['api.tailnet.test']),
      }),
    ).toThrow('lease-mismatch');
    expect(() =>
      runtimeOpenChoice({
        binding: { ...binding, host: 'foreign.test' },
        expectedRunId: runId,
        expectedLeaseId: leaseId,
        viewer: 'browser',
        allowedHosts: new Set(['api.tailnet.test']),
      }),
    ).toThrow('host-not-declared');
  });

  test('a reused fixed endpoint opens from its immutable run without inventing a lease', () => {
    const runId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const resource = RuntimeResourceSchema.parse({
      schema: 'runtime-resource/v1',
      definitionId: 'media-stack',
      actionId: 'desktop-app',
      definitionRevision: 2,
      target: {
        kind: 'macos-app',
        bundleId: 'org.example.App',
        applicationPath: '/Applications/App.app',
        guiSessionUid: 501,
        supportsAdditionalInstances: false,
      },
      desired: 'running',
      port: { kind: 'fixed', port: 41000 },
      endpoints: [{ id: 'http', binding: 'http', path: '/health', exposure: 'tailnet' }],
      environmentBindings: [],
      project: null,
    });
    const registry = DeploymentReservationRegistrySchema.parse({
      schema: 'deployment-reservations/v1',
      revision: 0,
      range: { from: 41000, to: 41999 },
      reservations: [],
      quarantined: [],
      occupants: [],
      runtimeLeases: [],
    });
    const endpoint = resource.endpoints[0];
    if (!endpoint) throw new Error('test endpoint is missing');
    const fixedEndpointUrl = `${['http:', '', 'node.tailnet.example:41000'].join('/')}/health`;

    expect(
      resolveInstalledRuntimeOpen({
        registry,
        exposureAddresses: { tailnet: 'node.tailnet.example' },
        operationId,
        runId,
        resource,
        endpoint,
        viewer: 'browser',
      }),
    ).toEqual({
      status: 'ok',
      choice: {
        schema: 'runtime-open-choice/v1',
        runId,
        endpointId: 'http',
        viewer: 'browser',
        url: fixedEndpointUrl,
      },
    });
    expect(
      resolveInstalledRuntimeOpen({
        registry,
        exposureAddresses: undefined,
        operationId,
        runId,
        resource,
        endpoint,
        viewer: 'browser',
      }),
    ).toEqual({
      status: 'host-unavailable',
      reason: 'the node declares no tailnet endpoint host',
    });
    expect(
      createRuntimePlan({
        definition: definition({
          actions: [
            {
              ...actionAt(definition()),
              id: resource.actionId,
              target: resource.target,
              ownership: 'borrowed',
              port: { kind: 'automatic', binding: 'http' },
              endpoints: resource.endpoints,
              readiness: {
                kind: 'http',
                endpoint: '/health',
                statuses: [200],
                timeoutMs: 10_000,
              },
            },
          ],
        }),
        capabilities,
        observed: new Map([
          [
            runtimeTargetIdentity(resource.target),
            {
              status: 'running',
              identity: {
                nodeId: 'node-runtime',
                bootId: 'boot',
                targetIdentity: runtimeTargetIdentity(resource.target),
                startToken: 'live',
                managerInvocation: null,
              },
            },
          ],
        ]),
      }).steps[0],
    ).toMatchObject({
      effect: 'blocked',
      blockedReason: 'reused endpoint requires a fixed port or a transferable live lease',
    });
  });

  test('resident owner serves the declared route and enforces caller grants before handlers', async () => {
    const root = await tempRoot('devkit-runtime-owner-');
    const events = createRuntimeEventHub();
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start() {
          return { status: 'failed', identity: null, reason: 'not used' };
        },
        async stop() {
          return { status: 'failed', reason: 'not used' };
        },
      },
      onChange: events.publish,
    });
    const owner = createRuntimeOwner({
      nodeId: 'node-runtime',
      bootId: 'boot',
      catalog: createRuntimeCatalog(createMemoryRuntimeCatalogStore()),
      operations,
      events,
      capabilities,
    });
    let authorized = 0;
    const service = await startResidentNodeReadService({
      socketPath: path.join(root, 'read.sock'),
      httpSocketPath: path.join(root, 'owner.sock'),
      runtimeOwner: owner,
      runtimeAccess: Object.assign(
        ({ caller, scope }: { caller: string; scope: string }) => {
          if (caller !== 'base-dev' || scope !== 'runtime-read')
            throw new Error('denied');
          authorized += 1;
        },
        /* The one caller holds `runtime-read` across the node, which names no target. */
        { grantedTargets: () => [] },
      ),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({}),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
      },
    });
    try {
      const envelope = (caller: string) => ({
        v: 1,
        id: crypto.randomUUID(),
        caller,
        service: RUNTIME_OWNER_SERVICE,
        /*
         * From the constant, because the ingress pins it as a literal and this test is
         * the reason that pin is worth having: written out, it went red on a surface
         * change with a 400 that named nothing. Reading it from the source keeps the
         * pin real for a client while keeping this fixture about grants.
         */
        revision: RUNTIME_OWNER_REVISION,
        operation: 'capabilities',
        payload: JSON.stringify({ requestId: crypto.randomUUID() }),
      });
      const allowed = await postRuntime(
        service.runtimeOwnerSocketPath,
        envelope('base-dev'),
      );
      expect(allowed.status).toBe(200);
      expect(allowed.body).toMatchObject({
        schema: 'runtime-owner-capabilities/v2',
        nodeId: 'node-runtime',
      });
      const denied = await postRuntime(
        service.runtimeOwnerSocketPath,
        envelope('foreign'),
      );
      expect(denied.status).toBeGreaterThanOrEqual(400);
      expect(authorized).toBe(1);
    } finally {
      await service.close();
    }
  });

  test('event subscribers receive bounded gap recovery and cancellation releases them', async () => {
    const events = createRuntimeEventHub({ maxQueued: 1 });
    const operations = createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          return { status: 'stopped', identity: null };
        },
        async start() {
          return { status: 'ready', identity: null, reason: null };
        },
        async stop() {
          return { status: 'stopped', reason: null };
        },
      },
    });
    const selected = definition();
    const accepted = await operations.accept({
      requestId: crypto.randomUUID(),
      definition: selected,
      plan: createRuntimePlan({ definition: selected, capabilities }),
    });
    const snapshotController = new AbortController();
    const snapshots = events.observe({
      operation: accepted.operation,
      signal: snapshotController.signal,
    });
    expect((await snapshots.next()).value?.kind).toBe('snapshot');
    snapshotController.abort();
    expect((await snapshots.next()).done).toBe(true);

    const changeController = new AbortController();
    const changes = events.observe({
      operation: accepted.operation,
      afterSequence: accepted.operation.sequence,
      signal: changeController.signal,
    });
    events.publish({ ...accepted.operation, sequence: 1 });
    events.publish({ ...accepted.operation, sequence: 2 });
    const overflow = await changes.next();
    expect(overflow.value).toMatchObject({ kind: 'gap', sequence: 2 });
    changeController.abort();
    expect((await changes.next()).done).toBe(true);
    expect(events.count()).toBe(0);
  });

  test('log slices are bounded, cursor-based and redact every environment value handed to a child', async () => {
    const root = await tempRoot('devkit-runtime-log-');
    const operationId = crypto.randomUUID();
    const directory = path.join(root, 'runtime-owner', 'runs', operationId, 'server');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'run.log'), 'ready token=super-secret\nnext\n');
    const first = await readRuntimeLog({
      stateRoot: root,
      operationId,
      actionId: 'server',
      maxBytes: 1_024,
      maxLines: 1,
      secrets: ['super-secret'],
    });
    expect(first).toMatchObject({ status: 'ok', lines: ['ready token=[REDACTED]'] });
    if (first.status !== 'ok') throw new Error('expected log slice');
    const second = await readRuntimeLog({
      stateRoot: root,
      operationId,
      actionId: 'server',
      after: first.cursor,
      maxBytes: 1_024,
      maxLines: 10,
    });
    expect(second).toMatchObject({ status: 'ok', lines: ['next'] });
    expect(
      (
        await readRuntimeLog({
          stateRoot: root,
          operationId,
          actionId: 'server',
          after: 'b:9999',
          maxBytes: 10,
          maxLines: 10,
        })
      ).status,
    ).toBe('gap');
  });

  test('descriptor is generated from every contract endpoint with read/write effects', () => {
    expect(RUNTIME_OWNER_DESCRIPTOR.service).toBe('stitchdevkit.runtime-owner');
    expect(RUNTIME_OWNER_DESCRIPTOR.operations.map((entry) => entry.id).sort()).toEqual([
      'app-control',
      'cancel',
      'capabilities',
      'describe',
      'dev-stand-pin',
      'dev-stand-pin-grants',
      'dev-stand-unpin',
      'external-close',
      'external-close-review',
      'external-force-close',
      'job-cancel',
      'job-observe',
      'job-start',
      'job-status',
      'jobs',
      'list',
      'logs',
      'observe',
      'observed-targets',
      'open',
      'operation',
      'plan',
      'propose',
      'register',
      'remove',
      'restart-execute',
      'restart-preview',
      'search',
      'start',
      'target-logs',
      'target-logs-follow',
      'transition-execute',
      'transition-preview',
      'update',
    ]);
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'start')?.effect,
    ).toBe('write');
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'observe')?.effect,
    ).toBe('read');
    /*
     * A job spends the machine's hours, so starting one is a write; the catalog and a
     * status read are not. The descriptor is generated from the contract, so this
     * assertion is what makes adding a route without deciding its effect a red test
     * rather than a default.
     */
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'job-start')
        ?.effect,
    ).toBe('write');
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'jobs')?.effect,
    ).toBe('read');
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'dev-stand-pin')
        ?.effect,
    ).toBe('write');
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find(
        (entry) => entry.id === 'dev-stand-pin-grants',
      )?.effect,
    ).toBe('read');
    expect(
      RUNTIME_OWNER_DESCRIPTOR.operations.find((entry) => entry.id === 'dev-stand-unpin')
        ?.effect,
    ).toBe('write');
  });
});
