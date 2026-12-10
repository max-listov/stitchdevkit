import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  DEFAULT_RESERVATION_RANGE,
  DeploymentReservationRegistrySchema,
} from '../src/deployment/reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../src/deployment/reservation-registry.ts';
import { releaseUndeclaredReservations } from '../src/deployment/reservation-release.ts';

const tempRoot = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};

test('a name the deployment stopped declaring releases its record; a port still held stays taken', async () => {
  const stateRoot = await tempRoot('undeclared-reservations-');
  const assignedAt = '2026-10-07T07:00:00.000Z';
  const entry = (variable: string, port: number) => ({
    identity,
    variable,
    port,
    assignedAt,
    probe: { outcome: 'not-probed', observedAt: assignedAt },
  });
  /*
   * Legacy registry state where a renamed variable and its successor still hold 3220 together
   * (new imports refuse two variables on one port, but older registries can carry both), plus a
   * third name with its own port that is no longer declared.
   */
  await writeDeploymentReservationRegistryUnderLock(
    stateRoot,
    DeploymentReservationRegistrySchema.parse({
      schema: 'deployment-reservations/v1',
      revision: 3,
      range: DEFAULT_RESERVATION_RANGE,
      reservations: [
        entry('BACKEND_PORT', 3220),
        entry('LEGACY_BACKEND_PORT', 3220),
        entry('METRICS_PORT', 3230),
      ],
      quarantined: [],
    }),
  );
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
