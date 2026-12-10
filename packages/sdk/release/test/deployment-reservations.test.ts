import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { bindDeploymentPlacement } from '../src/deployment/placement-binding.ts';
import {
  deploymentReservationFile,
  readDeploymentReservations,
} from '../src/deployment/reservation-registry.ts';
import { releaseDeploymentReservations } from '../src/deployment/reservation-release.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import {
  acquireRuntimePortLease,
  releaseRuntimePortLease,
  renewRuntimePortLease,
} from '../src/runtime/port-lease.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-reservations-');
  return root;
}

const deployment = (environment: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment,
});
const range = { from: 41_000, to: 41_002 };

test('competing first installs admit a whole set of claims for only one deployment', async () => {
  const root = await stateRoot();
  /* Two ports in the node's range and two deployments that read two each: one set fits. */
  const narrow = { from: range.from, to: range.from + 1 };
  const ports = { APP_PORT: null, EDGE_PORT: null };
  const requested = ['production', 'preview'].map((environment) => {
    const identity = deployment(environment);
    const runtimeRoot = path.join(root, environment);
    return bindDeploymentPlacement({
      stateRoot: root,
      identity,
      declaredRoot: runtimeRoot,
      ports,
      range: narrow,
      approved: { runtimeRoot, ports },
    });
  });
  const outcomes = await Promise.allSettled(requested);
  expect(outcomes.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
  const refusal = outcomes.find((entry) => entry.status === 'rejected');
  expect(refusal?.reason).toBeInstanceOf(Error);
  expect(String(refusal?.reason)).toContain(
    `node-binding-port-unavailable: APP_PORT: range-exhausted (${narrow.from}–${narrow.to})`,
  );
  const { deployments } = await readDeploymentRootRegistry(root);
  expect(deployments).toHaveLength(1);
  const [winner] = deployments;
  if (!winner) throw new Error('expected the admitted root');
  const { reservations } = await readDeploymentReservations(root);
  expect(reservations).toHaveLength(2);
  expect(reservations.map((entry) => entry.identity)).toEqual([
    winner.identity,
    winner.identity,
  ]);
});

test('the node never issues a leased or quarantined port, and a set it cannot fill files no partial claim', async () => {
  const root = await stateRoot();
  const operationId = crypto.randomUUID();
  const lease = await acquireRuntimePortLease({
    stateRoot: root,
    operationId,
    definitionId: 'preview',
    actionId: 'api',
    binding: 'http',
    ttlMs: 60_000,
    range,
  });
  if (lease.status !== 'leased') throw new Error('expected runtime lease');
  const identity = deployment('production');
  const runtimeRoot = path.join(root, 'app');
  /* The lease holds one of the two ports the range has; the deployment reads two. */
  const narrow = { from: lease.lease.port, to: lease.lease.port + 1 };
  const ports = { APP_PORT: null, EDGE_PORT: null };
  const bind = () =>
    bindDeploymentPlacement({
      stateRoot: root,
      identity,
      declaredRoot: runtimeRoot,
      ports,
      range: narrow,
      approved: { runtimeRoot, ports },
    });
  const before = await readDeploymentReservations(root);
  await expect(bind()).rejects.toThrow('EDGE_PORT: range-exhausted');
  expect(await readDeploymentReservations(root)).toEqual(before);
  expect(
    await releaseRuntimePortLease({
      stateRoot: root,
      leaseId: lease.lease.leaseId,
      operationId,
    }),
  ).toBe('released');
  const quarantined = await readDeploymentReservations(root);
  await expect(bind()).rejects.toThrow('EDGE_PORT: range-exhausted');
  expect(await readDeploymentReservations(root)).toEqual(quarantined);
  expect((await readDeploymentRootRegistry(root)).deployments).toEqual([]);
});

describe('deployment reservations', () => {
  test('runtime leases use the same allocator, bind to one operation and quarantine on release', async () => {
    const root = await stateRoot();
    const operationId = crypto.randomUUID();
    const first = await acquireRuntimePortLease({
      stateRoot: root,
      operationId,
      definitionId: 'preview',
      actionId: 'api',
      binding: 'http',
      ttlMs: 60_000,
      range,
    });
    const repeated = await acquireRuntimePortLease({
      stateRoot: root,
      operationId,
      definitionId: 'preview',
      actionId: 'api',
      binding: 'http',
      ttlMs: 60_000,
      range,
    });
    expect(repeated).toEqual(first);
    if (first.status !== 'leased') throw new Error('expected runtime lease');
    expect(
      await releaseRuntimePortLease({
        stateRoot: root,
        leaseId: first.lease.leaseId,
        operationId: crypto.randomUUID(),
      }),
    ).toBe('operation-mismatch');
    expect(
      await releaseRuntimePortLease({
        stateRoot: root,
        leaseId: first.lease.leaseId,
        operationId,
      }),
    ).toBe('released');
    const registry = await readDeploymentReservations(root, range);
    expect(registry.runtimeLeases).toEqual([]);
    expect(registry.quarantined.map((entry) => entry.port)).toEqual([first.lease.port]);
  });

  test('an expired runtime lease stays owned until fenced release and can be renewed', async () => {
    const root = await stateRoot();
    const operationId = crypto.randomUUID();
    let clock = new Date('2026-09-20T00:00:00.000Z');
    const first = await acquireRuntimePortLease({
      stateRoot: root,
      operationId,
      definitionId: 'preview',
      actionId: 'api',
      binding: 'http',
      ttlMs: 1_000,
      range: { from: 41_000, to: 41_000 },
      now: () => clock,
    });
    if (first.status !== 'leased') throw new Error('expected runtime lease');
    clock = new Date('2026-09-20T00:00:00.500Z');
    expect(
      await renewRuntimePortLease({
        stateRoot: root,
        leaseId: first.lease.leaseId,
        operationId,
        ttlMs: 1_000,
        now: () => clock,
      }),
    ).toBe('renewed');
    expect((await readDeploymentReservations(root)).runtimeLeases[0]?.expiresAt).toBe(
      '2026-09-20T00:00:01.500Z',
    );
    clock = new Date('2026-09-20T00:00:02.000Z');
    expect(
      await acquireRuntimePortLease({
        stateRoot: root,
        operationId: crypto.randomUUID(),
        definitionId: 'other',
        actionId: 'api',
        binding: 'http',
        ttlMs: 1_000,
        range: { from: 41_000, to: 41_000 },
        now: () => clock,
      }),
    ).toEqual({ status: 'range-exhausted', range: { from: 41_000, to: 41_000 } });
  });

  test('returns the same port for the same deployment every time', async () => {
    const root = await stateRoot();

    const first = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
    });
    const second = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
    });

    expect(first.status).toBe('reserved');
    expect(second).toEqual(first);
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(1);
  });

  test('gives two deployments of one project different ports', async () => {
    const root = await stateRoot();

    const production = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
    });
    const preview = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('preview'),
      variable: 'PORT',
      range,
    });

    if (production.status !== 'reserved' || preview.status !== 'reserved') {
      throw new Error('unreachable');
    }
    expect(production.reservation.port).not.toBe(preview.reservation.port);
  });

  test('never issues outside the range the node declared', async () => {
    const root = await stateRoot();
    for (const environment of ['a', 'b', 'c']) {
      await reserveFixtureDeploymentPort({
        stateRoot: root,
        identity: deployment(environment),
        variable: 'PORT',
        range,
      });
    }

    const exhausted = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('d'),
      variable: 'PORT',
      range,
    });

    expect(exhausted).toEqual({ status: 'range-exhausted', range });
    const ports = (await readDeploymentReservations(root)).reservations.map(
      (entry) => entry.port,
    );
    expect(ports.every((port) => port >= range.from && port <= range.to)).toBe(true);
  });

  /*
   * The registry is the authority on what it knows, and a listener it never knew
   * about is exactly what it does not know. This expectation used to read the other
   * way — the probe was recorded and the port handed out anyway — and that was
   * measured as the way a foreign listener becomes somebody else's readiness.
   */
  test('refuses every port of the range whose listener the registry never knew about', async () => {
    const root = await stateRoot();

    const refused = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
      probe: async () => 'occupied',
    });

    expect(refused).toEqual({
      status: 'port-occupied',
      ports: Array.from(
        { length: range.to - range.from + 1 },
        (_unused, index) => range.from + index,
      ),
    });
    expect((await readDeploymentReservations(root)).reservations).toEqual([]);

    /* Positive control: one free port in the range is enough, and it is recorded. */
    const free = range.to;
    const reserved = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
      probe: async (port) => (port === free ? 'free' : 'occupied'),
    });
    expect(reserved).toMatchObject({ status: 'reserved' });
    if (reserved.status !== 'reserved') throw new Error('unreachable');
    expect(reserved.reservation.port).toBe(free);
    expect(reserved.reservation.probe.outcome).toBe('free');
  });

  test('refuses a second deployment of an exclusive project', async () => {
    const root = await stateRoot();
    await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('production'),
      variable: 'PORT',
      range,
      exclusive: true,
    });

    const conflict = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('preview'),
      variable: 'PORT',
      range,
      exclusive: true,
    });

    expect(conflict).toMatchObject({ status: 'exclusive-conflict' });
    if (conflict.status !== 'exclusive-conflict') throw new Error('unreachable');
    expect(conflict.holder.environment).toBe('production');
  });

  /* A rollback is not a reason to move a port, and neither is a quiet process. */
  test('keeps the reservation until an explicit retirement releases it', async () => {
    const root = await stateRoot();
    const identity = deployment('production');
    const before = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range,
    });
    if (before.status !== 'reserved') throw new Error('unreachable');

    const released = await releaseDeploymentReservations({ stateRoot: root, identity });

    expect(released).toEqual([before.reservation.port]);
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(0);
  });

  test('quarantines a freed port instead of handing it straight back', async () => {
    const root = await stateRoot();
    const identity = deployment('production');
    const first = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range,
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    if (first.status !== 'reserved') throw new Error('unreachable');
    await releaseDeploymentReservations({
      stateRoot: root,
      identity,
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    const next = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('preview'),
      variable: 'PORT',
      range,
      now: () => new Date('2026-08-24T06:00:00.000Z'),
    });

    if (next.status !== 'reserved') throw new Error('unreachable');
    expect(next.reservation.port).not.toBe(first.reservation.port);
  });

  test('hands a port back once its quarantine has elapsed', async () => {
    const root = await stateRoot();
    const identity = deployment('production');
    const first = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_000 },
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    if (first.status !== 'reserved') throw new Error('unreachable');
    await releaseDeploymentReservations({
      stateRoot: root,
      identity,
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    const next = await reserveFixtureDeploymentPort({
      stateRoot: root,
      identity: deployment('preview'),
      variable: 'PORT',
      range: { from: 41_000, to: 41_000 },
      now: () => new Date('2026-08-26T05:00:00.000Z'),
    });

    if (next.status !== 'reserved') throw new Error('unreachable');
    expect(next.reservation.port).toBe(first.reservation.port);
  });

  test('refuses a corrupt registry rather than starting a new one', async () => {
    const root = await stateRoot();
    await writeFile(deploymentReservationFile(root), '{ not json');

    await expect(readDeploymentReservations(root)).rejects.toThrow(/registry-corrupt/);
  });
});

describe('release identity', () => {
  const sha = 'a'.repeat(40);

  /*
   * The question an operator actually asks. `sha` alone cannot answer it — it
   * ignores what the build consumed — and the serving digest cannot either,
   * because it includes the place.
   */
  test('is equal for two deployments of one revision built from the same inputs', () => {
    const production = computeReleaseIdentity({
      sha,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });
    const preview = computeReleaseIdentity({
      sha,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });

    expect(production.digest).toBe(preview.digest);
  });

  test('differs when a declared build input differs', () => {
    const left = computeReleaseIdentity({
      sha,
      buildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });
    const right = computeReleaseIdentity({
      sha,
      buildInputFingerprints: { lockfile: 'e'.repeat(64) },
    });

    expect(left.digest).not.toBe(right.digest);
  });

  test('differs when the revision differs', () => {
    const left = computeReleaseIdentity({ sha, buildInputFingerprints: {} });
    const right = computeReleaseIdentity({
      sha: 'b'.repeat(40),
      buildInputFingerprints: {},
    });

    expect(left.digest).not.toBe(right.digest);
  });
});

describe('reservation writes are serialized', () => {
  /*
   * The registry is the only authority on ownership, and an authority whose
   * decision and write are separate steps hands the same port to two deployments.
   */
  test('two concurrent reservations never receive the same port', async () => {
    const root = await stateRoot();

    const outcomes = await Promise.all(
      ['production', 'preview', 'staging'].map((environment) =>
        bindDeploymentPlacement({
          stateRoot: root,
          identity: deployment(environment),
          declaredRoot: path.join(root, environment),
          ports: { PORT: null },
        }),
      ),
    );

    const ports = outcomes.flatMap(({ reservations }) =>
      reservations.map((reservation) => reservation.port),
    );
    expect(ports).toHaveLength(3);
    expect(new Set(ports).size).toBe(3);
    expect((await readDeploymentReservations(root)).reservations).toHaveLength(3);
  });
});
