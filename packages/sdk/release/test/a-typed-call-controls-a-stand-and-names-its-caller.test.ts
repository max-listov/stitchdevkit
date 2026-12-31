import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client';
import { createServiceIngress } from '@stitchwire/client/server';
import { createHandler } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { Actor } from '../../src/actor.ts';
import { controlAppsByCall } from '../src/apps/typed-control.ts';
import type { AppsControlAction } from '../src/apps-control/contract.ts';
import { appsControlJournal } from '../src/apps-control/journal.ts';
import { DevStandDeclarationGone } from '../src/apps-control/methods.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { createRuntimeOperationOwner } from '../src/runtime/operation/operation.ts';
import { createRuntimeOwner } from '../src/runtime/owner/owner.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import { RUNTIME_OWNER_INGRESS_PATH } from '../src/runtime/owner/owner-policy.ts';
import { RuntimeOwnerRefusalError } from '../src/runtime/owner/owner-refusal.ts';
import {
  type RuntimeOwnerAccess,
  runtimeOwnerService,
} from '../src/runtime/owner/owner-service.ts';
import { createRuntimeCatalog } from '../src/runtime/target/catalog.ts';
import { createRuntimeEventHub } from '../src/runtime/target/events.ts';
import { createRuntimeOwnerWireClient } from '../src/runtime/wire/owner-wire-client.ts';
import {
  createMemoryRuntimeCatalogStore,
  createMemoryRuntimeOperationStore,
} from './fixtures/memory-stores.ts';

const tempRoot = temporaryRoots();
const OPERATOR: Actor = { kind: 'human', name: 'operator' };

/* `ops-panel` may control the shop stand's units, and nothing else. */
const access: RuntimeOwnerAccess = Object.assign(
  ({
    caller,
    scope,
    target,
  }: {
    caller: string;
    scope: string;
    target: string | null;
  }) => {
    if (
      caller !== 'ops-panel' ||
      scope !== 'app-control' ||
      (target !== null && !target.startsWith('shop-dev-'))
    )
      throw new Error('denied');
  },
  { grantedTargets: () => [] },
);

interface StandCall {
  root: string;
  roles: readonly string[];
  action: AppsControlAction;
  surface: string;
  caller: string | undefined;
  actor: Actor | undefined;
  persist: boolean | undefined;
}

async function node(options: { declarationGone?: boolean } = {}) {
  const root = await tempRoot('devkit-typed-control-');
  const unitDir = path.join(root, 'systemd');
  const policyDir = path.join(root, 'policy');
  const stateRoot = path.join(root, 'state');
  for (const dir of [unitDir, policyDir, stateRoot])
    await mkdir(dir, { recursive: true });
  for (const stand of ['shop-dev', 'lab-dev']) {
    await writeFile(
      path.join(unitDir, `${stand}-api.service`),
      ownedByStand(
        ['[Unit]', `Description=${stand} api`, '[Service]', 'ExecStart=/bin/true'],
        stand,
        'api',
        `/srv/${stand}`,
      ).contents,
    );
  }
  const standCalls: StandCall[] = [];
  const systemctl: string[][] = [];
  const events = createRuntimeEventHub();
  const owner = createRuntimeOwner({
    nodeId: 'fixture-node',
    bootId: 'fixture-boot',
    catalog: createRuntimeCatalog(createMemoryRuntimeCatalogStore()),
    events,
    operations: createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          throw new Error('application control opens no runtime operation');
        },
        async start() {
          throw new Error('application control opens no runtime operation');
        },
        async stop() {
          throw new Error('application control opens no runtime operation');
        },
      },
      onChange: events.publish,
    }),
    capabilities: [],
    appsControl: controlAppsByCall('linux', {
      systemdUnitDir: unitDir,
      policyDir,
      stateRoot,
      env: {},
      controlStand: async (input) => {
        if (options.declarationGone)
          throw new DevStandDeclarationGone('no stand declaration');
        standCalls.push({
          root: input.root,
          roles: input.roles,
          action: input.action,
          surface: input.surface,
          caller: input.caller,
          actor: input.actor,
          persist: input.persist,
        });
        return { status: 'ok' };
      },
      runSystemctl: async (args) => {
        systemctl.push([...args]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    }),
  });
  const door = createServiceIngress({
    descriptor: RUNTIME_OWNER_DESCRIPTOR,
    handler: createHandler({ services: [runtimeOwnerService(owner, access)] }),
  });
  /* The client of this release against the node's real door, as the caller named. */
  const clientAs = (caller: string) =>
    createRuntimeOwnerWireClient({
      target: 'runtime-node',
      client: {
        invokeService: async (call) => {
          const answered = await door(
            new Request(`http://ingress.invalid${RUNTIME_OWNER_INGRESS_PATH}`, {
              method: 'POST',
              body: JSON.stringify({
                v: 1,
                id: crypto.randomUUID(),
                caller,
                service: call.service,
                revision: call.revision,
                operation: call.operation,
                payload: call.payload,
              }),
            }),
          );
          return {
            v: LOCAL_API_VERSION,
            traceId: call.traceId ?? crypto.randomUUID(),
            outcome: {
              status: 'response',
              delivery: 'received',
              httpStatus: answered.status,
              payload: await answered.text(),
            },
          };
        },
        stream: () => {
          throw new Error('application control answers one response');
        },
      },
    });
  return { clientAs, standCalls, systemctl, stateRoot };
}

async function refusalOf(call: Promise<unknown>): Promise<RuntimeOwnerRefusalError> {
  const refused = await call.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof RuntimeOwnerRefusalError)) throw refused;
  return refused;
}

test('a granted caller stops a stand role by the stand method, for the person it names', async () => {
  const { clientAs, standCalls } = await node();
  const answer = await clientAs('ops-panel').controlApps({
    action: 'stop',
    kind: 'dev-stand',
    units: ['shop-dev-api.service'],
    persist: true,
    operator: OPERATOR,
  });
  expect(answer).toEqual({ status: 'ok' });
  expect(standCalls).toEqual([
    {
      root: '/srv/shop-dev',
      roles: ['api'],
      action: 'stop',
      surface: 'typed-call',
      caller: 'ops-panel',
      actor: OPERATOR,
      persist: true,
    },
  ]);
});

test('a unit outside the grant refuses the whole call before anything runs', async () => {
  const { clientAs, standCalls } = await node();
  const reached = await refusalOf(
    clientAs('ops-panel').controlApps({
      action: 'restart',
      kind: 'dev-stand',
      units: ['shop-dev-api.service', 'lab-dev-api.service'],
    }),
  );
  expect(reached.status).toBe(403);
  const stranger = await refusalOf(
    clientAs('stranger').controlApps({
      action: 'restart',
      kind: 'dev-stand',
      units: ['shop-dev-api.service'],
    }),
  );
  expect(stranger.status).toBe(403);
  expect(standCalls).toEqual([]);
});

test('keeping a role down after a reboot goes with stop of a stand only', async () => {
  const { clientAs, standCalls } = await node();
  const answer = await clientAs('ops-panel').controlApps({
    action: 'start',
    kind: 'dev-stand',
    units: ['shop-dev-api.service'],
    persist: true,
  });
  expect(answer.status).toBe('failed');
  expect(answer.detail).toStartWith('dev-stand-args-invalid:');
  expect(standCalls).toEqual([]);
});

test('the journal names the calling service beside the person it acts for', async () => {
  const { clientAs, systemctl, stateRoot } = await node({ declarationGone: true });
  /* The stand's repository is gone: its unit is taken off one by one. */
  const answer = await clientAs('ops-panel').controlApps({
    action: 'remove',
    kind: 'dev-stand',
    units: ['shop-dev-api.service'],
    operator: OPERATOR,
  });
  expect(answer).toEqual({ status: 'ok' });
  expect(systemctl[0]).toEqual(['stop', '--', 'shop-dev-api.service']);
  const read = await appsControlJournal(stateRoot).read();
  if (read.status !== 'ok') throw new Error(`journal ${read.status}`);
  expect(
    read.records.map((record) => [
      record.phase,
      record.action,
      record.surface,
      record.caller,
      record.actor,
      record.outcome,
    ]),
  ).toEqual([
    ['requested', 'remove', 'typed-call', 'ops-panel', OPERATOR, null],
    ['finished', 'remove', 'typed-call', 'ops-panel', OPERATOR, 'ok'],
  ]);
});
