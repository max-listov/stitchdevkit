import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServiceIngress } from '@stitchwire/client/server';
import { createHandler } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import { RuntimeOwnerCapabilityReadSchema } from '../src/runtime/owner/owner-capability.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import {
  RuntimeExternalCloseSchema,
  RuntimeExternalReviewSchema,
} from '../src/runtime/owner/owner-outcomes.ts';
import {
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';
import { runtimeOwnerService } from '../src/runtime/owner/owner-service.ts';

const tempRoot = temporaryRoots();

/** The real systemd adapter talks only to this test-owned command and state directory. */
async function fixture() {
  const root = await tempRoot('devkit-external-close-');
  const stateDir = path.join(root, 'systemd-state');
  await mkdir(stateDir);
  const systemctl = path.join(root, 'systemctl');
  await writeFile(
    systemctl,
    `#!/bin/sh
set -eu
for arg in "$@"; do
  case "$arg" in
    list-units)
      cat '${stateDir}/list.txt'
      exit 0
      ;;
    show)
      cat '${stateDir}/show.txt'
      exit 0
      ;;
    stop)
      shift
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --*|stop) shift ;;
          *) printf '%s\\n' "$1" >> '${stateDir}/stops'; shift ;;
        esac
      done
      : > '${stateDir}/list.txt'
      printf 'Id=fixture-app.service\\nActiveState=inactive\\nMainPID=0\\nInvocationID=\\n' > '${stateDir}/show.txt'
      exit 0
      ;;
  esac
done
exit 19
`,
  );
  await chmod(systemctl, 0o755);
  const run = async (birth: number) => {
    await writeFile(
      path.join(stateDir, 'list.txt'),
      'fixture-app.service loaded active running Fixture App\n',
    );
    await writeFile(
      path.join(stateDir, 'show.txt'),
      [
        'Id=fixture-app.service',
        'ActiveState=active',
        'MainPID=4242',
        `InvocationID=inv-${birth}`,
        'FragmentPath=/etc/systemd/system/fixture-app.service',
        'Transient=no',
        'Slice=system.slice',
        'ExecStart={ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun dist/app.js ; ignore_errors=no }',
        '',
      ].join('\n'),
    );
  };
  await run(1_700_000_000_000);
  const owner = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-fixture',
      environment: 'production',
      stateRoot: root,
    }),
    platform: 'linux',
    bootId: async () => 'fixture-boot',
    systemctl,
  });
  const handler = createHandler({
    services: [
      runtimeOwnerService(
        owner,
        Object.assign(
          ({
            caller,
            scope,
            target,
          }: {
            caller: string;
            scope: string;
            target: string | null;
          }) => {
            if (scope === 'runtime-read' && caller !== 'foreign') return;
            if (target !== 'fixture-app.service') throw new Error('wrong target');
            if (scope === 'runtime-open' && ['operator', 'reader'].includes(caller))
              return;
            if (scope === 'runtime-control' && caller === 'operator') return;
            throw new Error('scope not granted');
          },
          /* No caller here holds `dev-stand-pin`, the one scope whose targets the owner lists. */
          { grantedTargets: () => [] },
        ),
      ),
    ],
  });
  const door = createServiceIngress({ descriptor: RUNTIME_OWNER_DESCRIPTOR, handler });
  const call = async (
    operation: string,
    body: Record<string, unknown> = {},
    caller = 'operator',
  ) => {
    const raw = {
      v: 1,
      id: crypto.randomUUID(),
      caller,
      service: RUNTIME_OWNER_SERVICE,
      revision: RUNTIME_OWNER_REVISION,
      operation,
      payload: JSON.stringify({ requestId: crypto.randomUUID(), ...body }),
    };
    return door(
      new Request('http://ingress.invalid/v1/runtime-owner', {
        method: 'POST',
        body: JSON.stringify(raw),
      }),
    );
  };
  const sighting = async () => {
    const page = await owner.observedTargets();
    const systemd = page.drivers.find((entry) => entry.kind === 'systemd');
    if (systemd?.status !== 'listed' || !systemd.targets[0])
      throw new Error('no fixture target');
    return {
      targetId: systemd.targets[0].identity,
      observationId: systemd.targets[0].observationId,
    };
  };
  const review = async () => {
    const response = await call('external-close-review', await sighting());
    expect(response.status).toBe(200);
    const reviewed = RuntimeExternalReviewSchema.parse(await response.json());
    if (reviewed.status !== 'reviewed') throw new Error(JSON.stringify(reviewed));
    return { intentId: reviewed.intent.intentId };
  };
  const stops = async () =>
    readFile(path.join(stateDir, 'stops'), 'utf8').catch(() => '');
  return { owner, run, call, sighting, review, stops };
}

test('installed composition closes through the published ingress without admitting a definition', async () => {
  const node = await fixture();
  const response = await node.call('capabilities');
  const capabilities = RuntimeOwnerCapabilityReadSchema.parse(await response.json());
  expect(capabilities.externalClose).toBe(true);
  const intent = await node.review();
  const closed = await node.call('external-close', intent);
  expect(closed.status).toBe(200);
  expect(RuntimeExternalCloseSchema.parse(await closed.json()).status).toBe('closed');
  const replay = await node.call('external-close', intent);
  expect(RuntimeExternalCloseSchema.parse(await replay.json()).status).toBe(
    'stale-intent',
  );
  expect(await node.stops()).toBe('fixture-app.service\n');
  expect((await node.owner.list()).definitions).toEqual([]);
});

test('review rejects a stale sighting even though the registry still holds its original identity', async () => {
  const node = await fixture();
  const sighting = await node.sighting();
  await node.run(1_700_000_000_001);
  const response = await node.call('external-close-review', sighting);
  expect(RuntimeExternalReviewSchema.parse(await response.json()).status).toBe(
    'not-found',
  );
  expect(await node.stops()).toBe('');
});

test('close observes the manager again and refuses a new birth behind the same cached observation', async () => {
  const node = await fixture();
  const intent = await node.review();
  await node.run(1_700_000_000_001);
  const response = await node.call('external-close', intent);
  expect(RuntimeExternalCloseSchema.parse(await response.json()).status).toBe(
    'identity-changed',
  );
  expect(await node.stops()).toBe('');
  // A fresh listing and explicit review can authorize the new run.
  const current = await node.review();
  const closed = await node.call('external-close', current);
  expect(RuntimeExternalCloseSchema.parse(await closed.json()).status).toBe('closed');
  expect(await node.stops()).toBe('fixture-app.service\n');
});

test('read/open grants, another target and graceful control never authorize a force close', async () => {
  const node = await fixture();
  const intent = await node.review();
  expect((await node.call('external-close', intent, 'reader')).status).toBe(403);
  expect((await node.call('external-close', intent, 'foreign')).status).toBe(403);
  expect((await node.call('external-force-close', intent)).status).toBe(403);
  expect(
    (
      await node.call('external-close-review', {
        ...(await node.sighting()),
        targetId: 'other-app',
      })
    ).status,
  ).toBe(403);
  expect(await node.stops()).toBe('');
  // Denied requests do not consume another caller's intent.
  const closed = await node.call('external-close', intent);
  expect(RuntimeExternalCloseSchema.parse(await closed.json()).status).toBe('closed');
});

test('concurrent close requests spend one intent at most once', async () => {
  const node = await fixture();
  const intent = await node.review();
  const responses = await Promise.all([
    node.call('external-close', intent),
    node.call('external-close', intent),
  ]);
  const statuses = await Promise.all(
    responses.map(
      async (response) => RuntimeExternalCloseSchema.parse(await response.json()).status,
    ),
  );
  expect(statuses.sort()).toEqual(['closed', 'stale-intent']);
  expect(await node.stops()).toBe('fixture-app.service\n');
});
