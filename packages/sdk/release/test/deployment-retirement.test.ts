import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import {
  type DeploymentRetirementDriver,
  type DeploymentRetirementStep,
  deploymentRetirementFile,
  describeDeploymentRetirement,
  readDeploymentRetirement,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-retirement-');
  return root;
}

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'preview',
};

function recordingDriver(failAt?: DeploymentRetirementStep) {
  const calls: string[] = [];
  const step = (name: DeploymentRetirementStep) => async () => {
    if (failAt === name) throw new Error(`${name} refused`);
    calls.push(name);
  };
  const driver: DeploymentRetirementDriver & { removeData: () => Promise<void> } = {
    removeRoute: step('route'),
    stopProcesses: step('processes'),
    removeUnits: step('units'),
    unregister: step('catalog'),
    removeData: async () => {
      calls.push('data');
    },
  };
  return { driver, calls };
}

describe('deployment retirement', () => {
  test('removes the whole deployment and releases its port', async () => {
    const root = await stateRoot();
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const { driver, calls } = recordingDriver();

    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'preview no longer needed',
      driver,
    });

    expect(record.stoppedAt).toBeNull();
    expect(record.releasedPorts).toEqual([41_000]);
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(0);
    expect(describeDeploymentRetirement(record)).toContain('released 41000');
    expect(calls).toContain('catalog');
  });

  /*
   * Stop accepting traffic before you stop being able to serve it. The reverse
   * leaves a window where the route points at nothing.
   */
  test('removes the route before it stops the processes', async () => {
    const root = await stateRoot();
    const { driver, calls } = recordingDriver();

    await retireDeployment({ stateRoot: root, identity, reason: 'moved', driver });

    expect(calls.indexOf('route')).toBeLessThan(calls.indexOf('processes'));
    expect(calls).toEqual(['route', 'processes', 'units', 'catalog']);
  });

  test('names the step it stopped at and leaves the rest untouched', async () => {
    const root = await stateRoot();
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const { driver } = recordingDriver('units');

    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver,
    });

    expect(record).toMatchObject({ stoppedAt: 'units', detail: 'units refused' });
    expect(record.completed).toEqual(['route', 'processes']);
    /* The reservation is still held: retirement never half-frees a resource. */
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(1);
    expect(describeDeploymentRetirement(record)).toContain('stopped at units');
  });

  test('continues from where it stopped when called again', async () => {
    const root = await stateRoot();
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const failing = recordingDriver('units');
    await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: failing.driver,
    });
    const recovered = recordingDriver();

    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: recovered.driver,
    });

    expect(record.stoppedAt).toBeNull();
    expect(record.releasedPorts).toEqual([41_000]);
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(0);
  });

  /* Removing a deployment and removing its data are different decisions. */
  test('leaves the data alone unless removal is asked for separately', async () => {
    const root = await stateRoot();
    const kept = recordingDriver();
    const removed = recordingDriver();

    const withoutData = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: kept.driver,
    });
    const withData = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: removed.driver,
      removeData: true,
    });

    expect(withoutData.dataRemoved).toBe(false);
    expect(kept.calls).not.toContain('data');
    expect(withData.dataRemoved).toBe(true);
    expect(removed.calls).toContain('data');
  });

  test('is idempotent for a deployment that holds no reservation', async () => {
    const root = await stateRoot();
    const { driver } = recordingDriver();

    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'a deployment with no listener never had a port',
      driver,
    });

    expect(record.stoppedAt).toBeNull();
    expect(record.releasedPorts).toEqual([]);
  });
});

describe('retirement survives the process that ran it', () => {
  /*
   * Idempotent steps are not resume. Between "this step can be repeated" and
   * "the operation continues from where it stopped" lies the durable state that
   * was missing: the old test re-ran every fake callback and called that proof.
   */
  test('continues from the recorded step instead of walking the order again', async () => {
    const root = await stateRoot();
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const failing = recordingDriver('units');
    await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: failing.driver,
    });

    /* A fresh driver deployments in for a fresh process: nothing is carried in memory. */
    const resumed = recordingDriver();
    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: resumed.driver,
    });

    expect(record.stoppedAt).toBeNull();
    /* Route and processes were done before; they are not done again. */
    expect(resumed.calls).toEqual(['units', 'catalog']);
    expect(record.completed).toEqual([
      'route',
      'processes',
      'units',
      'reservation',
      'catalog',
    ]);
    expect(record.releasedPorts).toEqual([41_000]);
  });

  test('leaves a tombstone that outlives the call', async () => {
    const root = await stateRoot();
    const { driver } = recordingDriver();

    const record = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'preview no longer needed',
      driver,
    });

    const onDisk = await readDeploymentRetirement(root, identity);
    expect(onDisk).toMatchObject({
      reason: 'preview no longer needed',
      stoppedAt: null,
      completedAt: record.completedAt,
    });
    expect(onDisk?.completedAt).not.toBeNull();
  });

  test('a completed tombstone is not resumed: the identity deployed again is retired again whole', async () => {
    const root = await stateRoot();
    const first = recordingDriver();
    const done = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'preview expired',
      driver: first.driver,
    });
    expect(done.completedAt).not.toBeNull();

    /* The same identity came back (a preview run id reused, an operator redeploy) and expired again. */
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const second = recordingDriver();
    const again = await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'preview expired again',
      driver: second.driver,
    });

    expect(second.calls).toEqual(['route', 'processes', 'units', 'catalog']);
    expect(again).toMatchObject({
      reason: 'preview expired again',
      stoppedAt: null,
      releasedPorts: [41_000],
    });
    expect(again.revision).toBeGreaterThan(done.revision);
    expect(Date.parse(again.startedAt)).toBeGreaterThanOrEqual(
      Date.parse(done.startedAt),
    );
  });

  test('records a partial failure where a later call can find it', async () => {
    const root = await stateRoot();
    const { driver } = recordingDriver('units');

    await retireDeployment({ stateRoot: root, identity, reason: 'moved', driver });

    expect(await readDeploymentRetirement(root, identity)).toMatchObject({
      stoppedAt: 'units',
      completed: ['route', 'processes'],
      completedAt: null,
    });
  });

  test('moves the revision forward on every write', async () => {
    const root = await stateRoot();
    await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: recordingDriver('units').driver,
    });
    const first = await readDeploymentRetirement(root, identity);
    await retireDeployment({
      stateRoot: root,
      identity,
      reason: 'moved',
      driver: recordingDriver().driver,
    });
    const second = await readDeploymentRetirement(root, identity);

    expect(second?.revision).toBe((first?.revision ?? 0) + 1);
  });

  test('refuses a corrupt record rather than starting the retirement over', async () => {
    const root = await stateRoot();
    await mkdir(path.dirname(deploymentRetirementFile(root, identity)), {
      recursive: true,
    });
    await writeFile(deploymentRetirementFile(root, identity), '{ not json');

    await expect(readDeploymentRetirement(root, identity)).rejects.toThrow(
      /retirement-record-corrupt/,
    );
  });
});
