import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  describeDeploymentAdoption,
  importDeploymentPlacement,
} from '../src/deployment/adoption.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { transitionExternalOccupant } from '../src/deployment/external-occupant-transition.ts';
import {
  DEFAULT_QUARANTINE_MS,
  type ExternalOccupantSchema,
} from '../src/deployment/reservation-contract.ts';
import {
  deploymentReservationFile,
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../src/deployment/reservation-registry.ts';
import { releaseDeploymentReservations } from '../src/deployment/reservation-release.ts';
import { decideDeploymentPort } from '../src/deployment/reservations.ts';
import { readDeploymentRootRegistry } from '../src/deployment/roots.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { readHostAppsOwnership } from '../src/host-apps/ownership.ts';
import { describeNodePortMap, readNodePortMap } from '../src/node/port-map.ts';
import { acquireRuntimePortLease } from '../src/runtime/port-lease.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();

/** A whole machine's worth of placements, each imported on its own merits. */
async function importPlacements(input: {
  stateRoot: string;
  placements: readonly Parameters<typeof importDeploymentPlacement>[0]['placement'][];
}) {
  const outcomes = [];
  for (const placement of input.placements)
    outcomes.push(
      await importDeploymentPlacement({ stateRoot: input.stateRoot, placement }),
    );
  return outcomes;
}

async function nodeState(): Promise<string> {
  const root = await tempRoot('devkit-deployment-lifecycle-');
  return root;
}

function deployment(projectId: string): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
}

/**
 * A node that has just been installed knows about none of the placements
 * already running on the machine, so as far as the registry is concerned every
 * one of them is unowned — and the allocator is free to hand a running deployment's
 * port to a new one. That is the quiet failure reservations exist to prevent,
 * arriving through the door marked "migration".
 */
describe('importing what already runs', () => {
  test('keeps the port and the root exactly, and writes nothing the second time', async () => {
    const node = await nodeState();
    const placements = [
      {
        identity: deployment('legacy-shop'),
        runtimeRoot: '/srv/legacy-shop',
        port: { variable: 'PORT', port: 8080 },
      },
      { identity: deployment('legacy-worker'), runtimeRoot: '/srv/legacy-worker' },
    ];

    const first = await importPlacements({ stateRoot: node, placements });
    expect(first.map((outcome) => outcome.status)).toEqual(['imported', 'imported']);
    expect(first[0]).toMatchObject({
      runtimeRoot: '/srv/legacy-shop',
      port: 8080,
      changed: ['root', 'reservation'],
    });
    /* A placement without a port imports its root alone and is complete. */
    expect(first[1]).toMatchObject({ port: null, changed: ['root'] });

    const before = await readFile(
      path.join(node, 'deployment-reservations.json'),
      'utf8',
    );
    const again = await importPlacements({ stateRoot: node, placements });
    expect(again.every((outcome) => outcome.status === 'imported')).toBeTrue();
    expect(
      again.flatMap((outcome) =>
        outcome.status === 'imported' ? outcome.changed : ['x'],
      ),
    ).toEqual([]);
    /* Idempotent to the byte: a second import is not a second revision. */
    expect(await readFile(path.join(node, 'deployment-reservations.json'), 'utf8')).toBe(
      before,
    );
    const repeated = again[0];
    if (!repeated) throw new Error('the second import reports on the same deployment');
    expect(describeDeploymentAdoption(repeated)).toContain(
      'already owned, nothing written',
    );
    /* And the roots are the ones the machine already had, not new ones. */
    expect(
      (await readDeploymentRootRegistry(node)).deployments
        .map((entry) => entry.runtimeRoot)
        .sort(),
    ).toEqual(['/srv/legacy-shop', '/srv/legacy-worker']);
  });

  test('an imported port is never handed to another deployment', async () => {
    const node = await nodeState();
    await importPlacements({
      stateRoot: node,
      placements: [
        {
          identity: deployment('legacy-shop'),
          runtimeRoot: '/srv/legacy-shop',
          port: { variable: 'PORT', port: 41_000 },
        },
      ],
    });

    const issued = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('new-shop'),
      variable: 'PORT',
    });

    if (issued.status !== 'reserved') throw new Error('a port is issued');
    expect(issued.reservation.port).not.toBe(41_000);
  });

  test('refuses a port another deployment holds instead of moving anything', async () => {
    const node = await nodeState();
    await importPlacements({
      stateRoot: node,
      placements: [
        {
          identity: deployment('legacy-shop'),
          runtimeRoot: '/srv/legacy-shop',
          port: { variable: 'PORT', port: 8080 },
        },
      ],
    });

    const [refused] = await importPlacements({
      stateRoot: node,
      placements: [
        {
          identity: deployment('other-shop'),
          runtimeRoot: '/srv/other-shop',
          port: { variable: 'PORT', port: 8080 },
        },
      ],
    });

    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'port-owned-by-another-deployment',
    });
    /* The registry still says what it said: nothing was rewritten to fit. */
    const registry = await readDeploymentReservations(node);
    expect(registry.reservations).toHaveLength(1);
    expect(registry.reservations[0]?.identity.projectId).toBe('legacy-shop');
  });
});

describe('the quarantine belongs to the node', () => {
  test('installation copies the declared quarantine into the registry', async () => {
    const targetRoot = await tempRoot('devkit-deployment-quarantine-');

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      portQuarantineMs: 60_000,
      buildBinary: async (_source, destination) => {
        await Bun.write(destination, '#!/usr/bin/bash\n');
      },
    });

    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    expect((await readDeploymentReservations(stateRoot)).quarantineMs).toBe(60_000);
  });

  test('a node that declared none keeps the default', async () => {
    const node = await nodeState();
    expect((await readDeploymentReservations(node)).quarantineMs).toBe(
      DEFAULT_QUARANTINE_MS,
    );
  });

  test('issuing respects the quarantine the node wrote down', async () => {
    const node = await nodeState();
    const range = { from: 41_000, to: 41_001 };
    const first = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('one'),
      variable: 'PORT',
      range,
    });
    if (first.status !== 'reserved') throw new Error('a port is issued');
    await releaseDeploymentReservations({ stateRoot: node, identity: deployment('one') });

    /*
     * Inside the node's own quarantine the freed port is not reissued; past it,
     * the same call takes it back. Nothing about the two calls differs except
     * the clock they are shown.
     */
    const inside = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('two'),
      variable: 'PORT',
      range,
      quarantineMs: 60_000,
      now: () => new Date(Date.now() + 30_000),
    });
    if (inside.status !== 'reserved') throw new Error('a second port is issued');
    expect(inside.reservation.port).not.toBe(first.reservation.port);

    const outside = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('three'),
      variable: 'PORT',
      range,
      quarantineMs: 60_000,
      now: () => new Date(Date.now() + 120_000),
    });
    if (outside.status !== 'reserved') throw new Error('a third port is issued');
    expect(outside.reservation.port).toBe(first.reservation.port);
  });

  test('ownership, port-map, deployment allocator and runtime lease agree on 1h and 48h quarantine before, at and after expiry', async () => {
    const releasedAt = '2026-08-24T05:00:00.000Z';
    const releasedMs = Date.parse(releasedAt);
    const range = { from: 41_000, to: 41_000 };
    const cases = [
      {
        label: '1h',
        quarantineMs: 60 * 60 * 1_000,
        midBeforeMs: releasedMs + 30 * 60 * 1_000,
        afterPastDefaultCheckMs: releasedMs + 2 * 60 * 60 * 1_000,
      },
      {
        label: '48h',
        quarantineMs: 48 * 60 * 60 * 1_000,
        midBeforeMs: releasedMs + 25 * 60 * 60 * 1_000,
        afterPastDefaultCheckMs: releasedMs + 49 * 60 * 60 * 1_000,
      },
    ];

    for (const scenario of cases) {
      const node = await nodeState();
      await writeDeploymentReservationRegistryUnderLock(node, {
        schema: 'deployment-reservations/v1',
        revision: 1,
        range,
        reservations: [],
        quarantined: [{ port: 41_000, releasedAt }],
        quarantineMs: scenario.quarantineMs,
        occupants: [],
        runtimeLeases: [],
        occupantTransitions: [],
      });
      const expectedUntil = new Date(releasedMs + scenario.quarantineMs).toISOString();
      const registry = await readDeploymentReservations(node);

      /* Before expiry (including 25h for 48h, past the 24h default, and 1ms before boundary). */
      for (const instantMs of [
        scenario.midBeforeMs,
        releasedMs + scenario.quarantineMs - 1,
      ]) {
        const now = () => new Date(instantMs);
        const ownership = await readHostAppsOwnership({ stateRoot: node, now });
        const portMap = await readNodePortMap({ stateRoot: node, now });
        const decision = await decideDeploymentPort(
          { identity: deployment('next'), variable: 'PORT', range, now },
          registry,
        );
        const lease = await acquireRuntimePortLease({
          stateRoot: node,
          operationId: crypto.randomUUID(),
          definitionId: 'preview',
          actionId: 'api',
          binding: 'http',
          ttlMs: 60_000,
          range,
          now,
        });
        expect(ownership.quarantinedPorts).toEqual([
          { port: 41_000, until: expectedUntil },
        ]);
        expect(portMap.quarantined).toEqual([
          { port: 41_000, availableAt: expectedUntil },
        ]);
        expect(portMap.free).toEqual([]);
        expect(decision.outcome).toEqual({ status: 'range-exhausted', range });
        expect(lease).toEqual({ status: 'range-exhausted', range });
      }

      /* At exact expiry and after expiry (including 2h for 1h, well inside the 24h default). */
      for (const instantMs of [
        releasedMs + scenario.quarantineMs,
        scenario.afterPastDefaultCheckMs,
      ]) {
        const now = () => new Date(instantMs);
        const ownership = await readHostAppsOwnership({ stateRoot: node, now });
        const portMap = await readNodePortMap({ stateRoot: node, now });
        const decision = await decideDeploymentPort(
          { identity: deployment('next'), variable: 'PORT', range, now },
          registry,
        );
        expect(ownership.quarantinedPorts).toEqual([]);
        expect(portMap.quarantined).toEqual([]);
        expect(portMap.free).toEqual([41_000]);
        expect(decision.outcome).toMatchObject({
          status: 'reserved',
          reservation: { port: 41_000 },
        });
      }

      /* Lease allocator also issues the port once the registry's quarantine has elapsed. */
      const leasedAfter = await acquireRuntimePortLease({
        stateRoot: node,
        operationId: crypto.randomUUID(),
        definitionId: 'preview',
        actionId: 'api',
        binding: 'http',
        ttlMs: 60_000,
        range,
        now: () => new Date(scenario.afterPastDefaultCheckMs),
      });
      expect(leasedAfter).toMatchObject({ status: 'leased', lease: { port: 41_000 } });
    }
  });

  test('legacy registry without quarantineMs keeps the 24h default across ownership, port-map and allocator', async () => {
    const node = await nodeState();
    const releasedAt = '2026-08-24T05:00:00.000Z';
    const releasedMs = Date.parse(releasedAt);
    const range = { from: 41_000, to: 41_000 };
    await writeFile(
      deploymentReservationFile(node),
      JSON.stringify({
        schema: 'deployment-reservations/v1',
        revision: 1,
        range,
        reservations: [],
        quarantined: [{ port: 41_000, releasedAt }],
      }),
    );
    const registry = await readDeploymentReservations(node);
    expect(registry.quarantineMs).toBe(DEFAULT_QUARANTINE_MS);
    const expectedUntil = new Date(releasedMs + DEFAULT_QUARANTINE_MS).toISOString();

    const beforeNow = () => new Date(releasedMs + DEFAULT_QUARANTINE_MS - 1_000);
    expect(
      (await readHostAppsOwnership({ stateRoot: node, now: beforeNow })).quarantinedPorts,
    ).toEqual([{ port: 41_000, until: expectedUntil }]);
    expect(
      (await readNodePortMap({ stateRoot: node, now: beforeNow })).quarantined,
    ).toEqual([{ port: 41_000, availableAt: expectedUntil }]);
    expect(
      (
        await decideDeploymentPort(
          { identity: deployment('next'), variable: 'PORT', range, now: beforeNow },
          registry,
        )
      ).outcome,
    ).toEqual({ status: 'range-exhausted', range });

    const atExpiryNow = () => new Date(releasedMs + DEFAULT_QUARANTINE_MS);
    expect(
      (await readHostAppsOwnership({ stateRoot: node, now: atExpiryNow }))
        .quarantinedPorts,
    ).toEqual([]);
    expect((await readNodePortMap({ stateRoot: node, now: atExpiryNow })).free).toEqual([
      41_000,
    ]);
    expect(
      (
        await decideDeploymentPort(
          { identity: deployment('next'), variable: 'PORT', range, now: atExpiryNow },
          registry,
        )
      ).outcome,
    ).toMatchObject({ status: 'reserved', reservation: { port: 41_000 } });
  });
});

/**
 * Everything outside the node's range belonged to nobody, and on a real machine
 * that is where the database, the cache, the router and the resident
 * development application live. There are not fewer of them than managed
 * deployments — and no side described a single one.
 */
describe('ports held by something that is not a deployment', () => {
  test('a declared occupant keeps its port out of every issue', async () => {
    const node = await nodeState();
    const range = { from: 41_000, to: 41_002 };
    const declared = await declareExternalOccupant({
      stateRoot: node,
      occupant: {
        name: 'postgres',
        port: 41_001,
        reason: 'the database has held this port since before the node existed',
        permanence: 'permanent',
      },
    });
    expect(declared).toMatchObject({ status: 'declared', changed: true });

    const issued: number[] = [];
    for (const projectId of ['one', 'two']) {
      const outcome = await reserveFixtureDeploymentPort({
        stateRoot: node,
        identity: deployment(projectId),
        variable: 'PORT',
        range,
      });
      if (outcome.status !== 'reserved') throw new Error('a port is issued');
      issued.push(outcome.reservation.port);
    }

    expect(issued.sort()).toEqual([41_000, 41_002]);
  });

  test('accepts an occupant outside the range and still issues only inside it', async () => {
    const node = await nodeState();
    const range = { from: 41_000, to: 41_000 };
    expect(
      await declareExternalOccupant({
        stateRoot: node,
        occupant: {
          name: 'router',
          port: 443,
          reason: 'the machine terminates TLS here',
          permanence: 'permanent',
        },
      }),
    ).toMatchObject({ status: 'declared' });

    /* The range means "where the node issues from", never "what the node knows". */
    const outcome = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('one'),
      variable: 'PORT',
      range,
    });
    if (outcome.status !== 'reserved') throw new Error('a port is issued');
    expect(outcome.reservation.port).toBe(41_000);
    expect((await readNodePortMap({ stateRoot: node })).occupants).toHaveLength(1);
  });

  test('refuses a port a deployment already holds, and is idempotent for its own', async () => {
    const node = await nodeState();
    const held = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('one'),
      variable: 'PORT',
    });
    if (held.status !== 'reserved') throw new Error('a port is issued');

    expect(
      await declareExternalOccupant({
        stateRoot: node,
        occupant: {
          name: 'cache',
          port: held.reservation.port,
          reason: 'wrong: this one is ours',
          permanence: 'permanent',
        },
      }),
    ).toMatchObject({ status: 'refused', reason: 'port-held-by-deployment' });

    const occupant: z.input<typeof ExternalOccupantSchema> = {
      name: 'cache',
      port: 6379,
      reason: 'the cache holds this permanently',
      permanence: 'permanent',
      declaredAt: '2026-08-25T00:00:00.000Z',
    };
    await declareExternalOccupant({ stateRoot: node, occupant });
    expect(await declareExternalOccupant({ stateRoot: node, occupant })).toMatchObject({
      status: 'declared',
      changed: false,
    });
    expect(
      await declareExternalOccupant({
        stateRoot: node,
        occupant: { ...occupant, name: 'someone-else' },
      }),
    ).toMatchObject({ status: 'refused', reason: 'port-held-by-another-occupant' });
  });

  test('releasing an occupant serves the same quarantine a deployment does', async () => {
    const node = await nodeState();
    await declareExternalOccupant({
      stateRoot: node,
      occupant: {
        name: 'old-dev-app',
        port: 41_000,
        reason: 'a resident development application',
        permanence: 'until-released',
      },
    });

    const expected = (await readDeploymentReservations(node)).occupants.find(
      (one) => one.name === 'old-dev-app',
    );
    if (!expected) throw new Error('fixture occupant missing');
    expect(
      await transitionExternalOccupant({
        stateRoot: node,
        request: { requestId: crypto.randomUUID(), expected, action: { kind: 'retire' } },
        probe: async () => 'free',
      }),
    ).toMatchObject({ status: 'completed', changed: true });
    const inside = await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('one'),
      variable: 'PORT',
      range: { from: 41_000, to: 41_001 },
      quarantineMs: 60_000,
      now: () => new Date(Date.now() + 30_000),
    });
    if (inside.status !== 'reserved') throw new Error('a port is issued');
    expect(inside.reservation.port).toBe(41_001);
  });

  test('answers the question a person asks: which port do I take', async () => {
    const node = await nodeState();
    const range = { from: 41_000, to: 41_003 };
    await reserveFixtureDeploymentPort({
      stateRoot: node,
      identity: deployment('one'),
      variable: 'PORT',
      range,
    });
    await declareExternalOccupant({
      stateRoot: node,
      occupant: {
        name: 'postgres',
        port: 5432,
        reason: 'the database',
        permanence: 'permanent',
      },
    });

    const map = await readNodePortMap({ stateRoot: node });
    expect(map.deployments).toHaveLength(1);
    expect(map.occupants).toHaveLength(1);
    /* Both categories, and what is actually free — not what looks quiet. */
    expect(map.free).toEqual([41_001, 41_002, 41_003]);
    const described = describeNodePortMap(map);
    expect(described).toContain('production');
    expect(described).toContain('occupant');
    expect(described).toContain('next free: 41001');
  });
});
