import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseProjectBaseSchema } from '../src/contract/project-schema.ts';
import { ProductionRuntimeTargetSchema } from '../src/contract/runtime-manifest.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { bindDeploymentPlacement } from '../src/deployment/placement-binding.ts';
import { buildReservationCorrection } from '../src/deployment/reservation-correction.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import {
  decideAdoptedPort,
  importDeploymentReservation,
} from '../src/deployment/reservations.ts';
import { deploymentPortInTheWay, nodeTakenPorts } from '../src/deployment/taken-ports.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { acquireRuntimePortLease } from '../src/runtime/port-lease.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

/*
 * The standby port of a role behind the traffic switch is a reservation of its own, and every
 * allocator of the node reads the taken ports through one reader (`nodeTakenPorts`): a lease, an
 * external occupant and a reservation correction are each refused the port a candidate is about
 * to listen on, and the port map does not offer it as free.
 */

const roots = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const range = { from: 41_300, to: 41_302 };

async function nodeWithStandby() {
  const stateRoot = await roots('standby-taken-');
  const reserved = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity,
    variable: 'PORT',
    standby: true,
  });
  expect(reserved).toMatchObject({
    reservation: { port: 41_300 },
    standby: { port: 41_301 },
  });
  return stateRoot;
}

const lease = (stateRoot: string, requestedPort?: number) =>
  acquireRuntimePortLease({
    stateRoot,
    range,
    operationId: crypto.randomUUID(),
    definitionId: 'def',
    actionId: 'act',
    binding: 'port',
    ttlMs: 60_000,
    ...(requestedPort === undefined ? {} : { requestedPort }),
  });

test('the one reader names the standby port as a standby reservation of the deployment', async () => {
  const registry = await readDeploymentReservations(await nodeWithStandby(), range);
  const taken = nodeTakenPorts(registry, Date.now());
  expect(
    taken
      .get(41_301)
      ?.map((holder) =>
        holder.kind === 'standby'
          ? `standby ${holder.reservation.variable}`
          : holder.kind,
      ),
  ).toEqual(['standby devkit-standby:PORT']);
  expect(taken.get(41_300)?.map((holder) => holder.kind)).toEqual(['reservation']);
  expect(taken.has(41_302)).toBeFalse();
});

test("a deployment cannot file a role's port on its own standby port, and only the standby entry stands there", async () => {
  const stateRoot = await nodeWithStandby();
  const registry = await readDeploymentReservations(stateRoot, range);
  const taken = nodeTakenPorts(registry, Date.now());
  /* The one check: its own deployment is not let past a standby port. */
  expect(
    deploymentPortInTheWay(taken, 41_301, { identity, variable: 'web:PORT' })?.kind,
  ).toBe('standby');
  expect(
    deploymentPortInTheWay(taken, 41_301, { identity, variable: 'devkit-standby:PORT' }),
  ).toBeNull();
  /* Its own role's port is its own; another deployment is refused it. */
  expect(
    deploymentPortInTheWay(taken, 41_300, { identity, variable: 'PORT' }),
  ).toBeNull();
  expect(
    deploymentPortInTheWay(taken, 41_300, {
      identity: { ...identity, deploymentId: 'other' },
      variable: 'PORT',
    })?.kind,
  ).toBe('reservation');
  /*
   * A role of the same deployment served on that port today does not adopt it: the adoption is
   * refused by the one check, and writes nothing.
   */
  const adopted = decideAdoptedPort(
    { identity, variable: 'web:PORT', port: 41_301 },
    registry,
  );
  expect(adopted.outcome).toMatchObject({
    status: 'refused',
    reason: 'port-is-a-standby-port',
  });
  expect(adopted.registry).toBe(registry);
});

test('a deployment cannot file two different variables on the same port, while keeping its own variable idempotent', async () => {
  const stateRoot = await nodeWithStandby();
  const registry = await readDeploymentReservations(stateRoot, range);
  const taken = nodeTakenPorts(registry, Date.now());
  /* Another variable of the same deployment is refused; the same variable stays allowed. */
  expect(
    deploymentPortInTheWay(taken, 41_300, { identity, variable: 'web:PORT' })?.kind,
  ).toBe('reservation');
  expect(
    deploymentPortInTheWay(taken, 41_300, { identity, variable: 'PORT' }),
  ).toBeNull();
  const conflict = decideAdoptedPort(
    { identity, variable: 'web:PORT', port: 41_300 },
    registry,
  );
  expect(conflict.outcome).toMatchObject({
    status: 'refused',
    reason: 'variable-conflict',
  });
  expect(conflict.registry).toBe(registry);
  expect(
    decideAdoptedPort({ identity, variable: 'PORT', port: 41_300 }, registry).outcome,
  ).toMatchObject({ status: 'imported', changed: false });
  expect(
    await importDeploymentReservation({
      stateRoot,
      identity,
      variable: 'web:PORT',
      port: 41_300,
    }),
  ).toMatchObject({ status: 'refused', reason: 'variable-conflict' });
  expect(
    await importDeploymentReservation({
      stateRoot,
      identity,
      variable: 'PORT',
      port: 41_300,
    }),
  ).toMatchObject({ status: 'imported', changed: false });

  /* Adopting the same served port for two variables of one deployment is refused, writing nothing. */
  const freshRoot = await roots('same-deployment-port-');
  const declaredRoot = path.join(freshRoot, 'shop');
  const bindRange = { from: 41_000, to: 41_005 };
  await expect(
    bindDeploymentPlacement({
      stateRoot: freshRoot,
      identity,
      declaredRoot,
      range: bindRange,
      ports: {
        'api:PORT': { port: 41_000, source: 'passport', domain: 'api.example' },
        'web:PORT': { port: 41_000, source: 'passport', domain: 'web.example' },
      },
    }),
  ).rejects.toThrow(/deployment-port-adoption-refused[\s\S]*already held by api:PORT/);
  expect((await readDeploymentReservations(freshRoot)).reservations).toEqual([]);

  /* Once api:PORT holds 41000, a later release adopting 41000 for web:PORT is refused too. */
  const first = await bindDeploymentPlacement({
    stateRoot: freshRoot,
    identity,
    declaredRoot,
    range: bindRange,
    ports: { 'api:PORT': null },
  });
  expect(first.reservations.map((entry) => [entry.variable, entry.port])).toEqual([
    ['api:PORT', 41_000],
  ]);
  const beforeSecond = await readDeploymentReservations(freshRoot);
  await expect(
    bindDeploymentPlacement({
      stateRoot: freshRoot,
      identity,
      declaredRoot,
      range: bindRange,
      ports: {
        'api:PORT': null,
        'web:PORT': { port: 41_000, source: 'passport', domain: 'web.example' },
      },
    }),
  ).rejects.toThrow(/deployment-port-adoption-refused[\s\S]*already held by api:PORT/);
  expect(await readDeploymentReservations(freshRoot)).toEqual(beforeSecond);

  /* Positive control: re-binding / re-adopting the same variable of the same deployment succeeds. */
  const repeated = await bindDeploymentPlacement({
    stateRoot: freshRoot,
    identity,
    declaredRoot,
    range: bindRange,
    ports: {
      'api:PORT': { port: 41_000, source: 'passport', domain: 'api.example' },
    },
  });
  expect(repeated.reservations.map((entry) => [entry.variable, entry.port])).toEqual([
    ['api:PORT', 41_000],
  ]);
  expect(await readDeploymentReservations(freshRoot)).toEqual(beforeSecond);
});

test('a runtime lease is never given a standby port, asked for or not', async () => {
  const stateRoot = await nodeWithStandby();
  expect(await lease(stateRoot, 41_301)).toEqual({
    status: 'port-conflict',
    port: 41_301,
  });
  expect(await lease(stateRoot)).toMatchObject({
    status: 'leased',
    lease: { port: 41_302 },
  });
  /* The range is now full: the standby port is not the one left over. */
  expect(await lease(stateRoot)).toMatchObject({ status: 'range-exhausted' });
});

test("an external occupant is refused a standby port as the deployment's", async () => {
  const stateRoot = await nodeWithStandby();
  const occupant = (port: number) =>
    declareExternalOccupant({
      stateRoot,
      occupant: { name: 'cache', port, reason: 'a cache', permanence: 'permanent' },
    });
  expect(await occupant(41_301)).toMatchObject({
    status: 'refused',
    reason: 'port-held-by-deployment',
    detail: 'port 41301 is held by shop/primary/production',
  });
  expect(await occupant(41_302)).toMatchObject({ status: 'declared', changed: true });
});

test('a reservation correction does not move a role onto a standby port', async () => {
  const stateRoot = await nodeWithStandby();
  const registry = await readDeploymentReservations(stateRoot, range);
  const correct = (to: number) =>
    buildReservationCorrection({
      registry,
      source: {
        identity,
        runtimeRoot: '/srv/shop',
        repositoryId: 'shop',
        declarationDigest: 'a'.repeat(64),
        ports: new Map([['PORT', to]]),
        fence: 'b'.repeat(64),
      },
      request: {
        requestId: crypto.randomUUID(),
        sha: 'c'.repeat(40),
        expectedRevision: registry.revision,
        expectedDigest: 'd'.repeat(64),
      },
      digest: 'd'.repeat(64),
    });
  expect(() => correct(41_301)).toThrow('reservation-recovery-port-owned: PORT');
  expect(correct(41_302).receipt.changes).toEqual([
    { variable: 'PORT', from: 41_300, to: 41_302 },
  ]);
});

test('the port map does not offer a standby port as free', async () => {
  const map = await readNodePortMap({ stateRoot: await nodeWithStandby() });
  expect(map.free).toEqual([41_302]);
  expect(map.deployments).toMatchObject([{ port: 41_300, standbyPort: 41_301 }]);
});

test('a project cannot declare a port or a target under the name the node files standby ports in', () => {
  const ports = (names: string[]) =>
    ReleaseProjectBaseSchema.shape.environmentNames.safeParse({ ports: names });
  const refused = ports(['api:PORT', 'devkit-standby-api:PORT']);
  expect(refused.success).toBeFalse();
  expect(JSON.stringify(refused.error?.issues)).toContain(
    'port-name-reserved: devkit-standby-api:PORT',
  );
  expect(ports(['devkit-standby:PORT']).success).toBeFalse();
  expect(ports(['api:PORT', 'web:PORT']).success).toBeTrue();
  const target = (id: string) =>
    JSON.stringify(
      ProductionRuntimeTargetSchema.safeParse({ id, kind: 'systemd' }).error,
    );
  expect(target('devkit-standby-api')).toContain(
    'target-id-reserved: devkit-standby-api',
  );
  expect(target('devkit-standby')).toContain('target-id-reserved');
  expect(target('api')).not.toContain('target-id-reserved');
});
