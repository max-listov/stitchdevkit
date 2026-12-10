import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  deploymentReservationFile,
  readDeploymentReservations,
} from '../src/deployment/reservation-registry.ts';
import { releaseDeploymentReservations } from '../src/deployment/reservation-release.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();

const deployment = (deploymentId: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId,
  environment: 'production',
});
const range = { from: 41_100, to: 41_104 };

test('a role behind the switch is given a standby port beside its own, and keeps both', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  const first = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  expect(first).toMatchObject({
    status: 'reserved',
    reservation: { port: 41_100, variable: 'PORT' },
    standby: { port: 41_101, variable: 'devkit-standby:PORT' },
  });
  /* Asking again returns the same two ports rather than burning new ones. */
  const again = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  expect(again).toMatchObject({
    reservation: { port: 41_100 },
    standby: { port: 41_101 },
  });
  /* Another deployment never receives the standby port. */
  const other = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('second'),
    variable: 'PORT',
  });
  expect(other).toMatchObject({ reservation: { port: 41_102 } });
  expect(other).not.toHaveProperty('standby');
});

test('a reservation that comes behind the switch later gains its standby port and keeps its own', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
  });
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('second'),
    variable: 'PORT',
  });
  const moved = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  expect(moved).toMatchObject({
    reservation: { port: 41_100 },
    standby: { port: 41_102 },
  });
  const registry = await readDeploymentReservations(stateRoot, range);
  expect(
    registry.reservations.map((entry) => [
      entry.identity.deploymentId,
      entry.variable,
      entry.port,
    ]),
  ).toEqual([
    ['primary', 'PORT', 41_100],
    ['second', 'PORT', 41_101],
    ['primary', 'devkit-standby:PORT', 41_102],
  ]);
});

test('a scoped role stands beside under its target, and a preview standby port expires with the role', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  const reserved = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'api:PORT',
    profile: 'preview',
    ttlMs: 60_000,
    now: () => new Date('2026-12-08T00:00:00.000Z'),
    standby: true,
  });
  expect(reserved).toMatchObject({
    reservation: { variable: 'api:PORT', expiresAt: '2026-12-08T00:01:00.000Z' },
    standby: {
      variable: 'devkit-standby-api:PORT',
      profile: 'preview',
      expiresAt: '2026-12-08T00:01:00.000Z',
    },
  });
  /* A redeployment renews the role's time to live, and the standby port's with it. */
  const renewed = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'api:PORT',
    profile: 'preview',
    ttlMs: 60_000,
    now: () => new Date('2026-12-08T00:00:30.000Z'),
    standby: true,
  });
  expect(renewed).toMatchObject({
    standby: { port: 41_101, expiresAt: '2026-12-08T00:01:30.000Z' },
  });
  const bytes = await readFile(deploymentReservationFile(stateRoot), 'utf8');
  expect(bytes).not.toContain('standbyPort');
});

test("a port the deployment declares under its role's standby key is refused by name, not taken as the standby port", async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  const refused = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
    declared: ['PORT', 'devkit-standby:PORT'],
  });
  expect(refused).toMatchObject({ status: 'refused', reason: 'standby-key-declared' });
  expect(refused.status === 'refused' ? refused.detail : '').toContain(
    'devkit-standby:PORT is declared by this deployment',
  );
  expect((await readDeploymentReservations(stateRoot, range)).reservations).toEqual([]);
  /* The same request without that name declared is given its standby port. */
  const granted = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
    declared: ['PORT'],
  });
  expect(granted).toMatchObject({ standby: { variable: 'devkit-standby:PORT' } });
});

test('a standby port is released and quarantined with the deployment, and no deployment takes it while quarantined', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  const released = await releaseDeploymentReservations({
    stateRoot,
    identity: deployment('primary'),
  });
  expect(released).toEqual([41_100, 41_101]);
  const next = await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('second'),
    variable: 'PORT',
    standby: true,
  });
  expect(next).toMatchObject({
    reservation: { port: 41_102 },
    standby: { port: 41_103 },
  });
});

test('no standby port left in the range refuses the reservation rather than half-granting it', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  const tight = { from: 41_200, to: 41_200 };
  const refused = await reserveFixtureDeploymentPort({
    stateRoot,
    range: tight,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  expect(refused).toEqual({ status: 'range-exhausted', range: tight });
  expect((await readDeploymentReservations(stateRoot, tight)).reservations).toEqual([]);
});

test('the node port map does not offer a standby port as free', async () => {
  const stateRoot = await tempRoot('devkit-standby-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: deployment('primary'),
    variable: 'PORT',
    standby: true,
  });
  const map = await readNodePortMap({ stateRoot });
  expect(map.free).toEqual([41_102, 41_103, 41_104]);
});
