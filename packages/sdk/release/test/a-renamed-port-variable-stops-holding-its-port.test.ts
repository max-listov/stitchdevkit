import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { releaseUndeclaredReservations } from '../src/deployment/reservation-release.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';

const tempRoot = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

test('a name the deployment stopped declaring releases its record; a port still held stays taken', async () => {
  const stateRoot = await tempRoot('undeclared-reservations-');
  const file = async (variable: string, port: number) => {
    const outcome = await importDeploymentReservation({
      stateRoot,
      identity,
      variable,
      port,
    });
    if (outcome.status !== 'imported') throw new Error(`${variable}: ${outcome.status}`);
  };
  /* Renamed on the same port: the new name and the old one hold 3220 together. */
  await file('BACKEND_PORT', 3220);
  await file('LEGACY_BACKEND_PORT', 3220);
  /* A name with its own port, no longer read either. */
  await file('METRICS_PORT', 3230);
  const released = await releaseUndeclaredReservations({
    stateRoot,
    identity,
    declared: ['BACKEND_PORT'],
    now: () => new Date('2026-10-07T07:30:00.000Z'),
  });
  expect(released.map((entry) => entry.variable).sort()).toEqual([
    'LEGACY_BACKEND_PORT',
    'METRICS_PORT',
  ]);
  const registry = await readDeploymentReservations(stateRoot);
  expect(registry.reservations.map((entry) => `${entry.variable}:${entry.port}`)).toEqual(
    ['BACKEND_PORT:3220'],
  );
  expect(registry.quarantined.map((entry) => entry.port)).toEqual([3230]);
  /* Nothing undeclared left: a second binding changes nothing. */
  expect(
    await releaseUndeclaredReservations({
      stateRoot,
      identity,
      declared: ['BACKEND_PORT'],
    }),
  ).toEqual([]);
});
