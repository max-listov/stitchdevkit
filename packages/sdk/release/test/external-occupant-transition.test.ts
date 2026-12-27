import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { transitionExternalOccupant } from '../src/deployment/external-occupant-transition.ts';
import { ExternalOccupantTransitionRequestSchema } from '../src/deployment/reservation-contract.ts';
import {
  deploymentReservationFile,
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../src/deployment/reservation-registry.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';

const tempRoot = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'production',
};
test('the apps command parses a request, returns a typed receipt and a meaningful refusal exit', async () => {
  const f = await fixture();
  const file = path.join(f.stateRoot, 'request.json');
  const request = {
    requestId: randomUUID(),
    expected: f.expected,
    action: { kind: 'transfer', identity, variable: 'PORT' },
  };
  await writeFile(file, JSON.stringify(request));
  const run = async (...more: string[]) => {
    let output = '';
    let error = '';
    const exitCode = await runHostAppsCli({
      args: ['occupant-transition', '--request', file, '--json', ...more],
      portStateRoot: async () => f.stateRoot,
      isTTY: false,
      write: (text) => {
        output += text;
      },
      stderr: (text) => {
        error += text;
      },
    });
    expect(error).toBe('');
    return { exitCode, result: JSON.parse(output) };
  };
  expect(await run()).toMatchObject({
    exitCode: 0,
    result: { status: 'completed', changed: true },
  });
  expect(await run()).toMatchObject({
    exitCode: 0,
    result: { status: 'completed', changed: false },
  });
  const before = await readFile(deploymentReservationFile(f.stateRoot));
  await writeFile(
    file,
    JSON.stringify({ ...request, expected: { ...f.expected, name: 'foreign' } }),
  );
  expect(await run()).toMatchObject({
    exitCode: 1,
    result: { status: 'refused', reason: 'request-conflict' },
  });
  expect(await readFile(deploymentReservationFile(f.stateRoot))).toEqual(before);
  const permanent = await permanentOccupant(f.stateRoot);
  await writeFile(
    file,
    JSON.stringify({
      requestId: randomUUID(),
      expected: permanent,
      action: { kind: 'retire' },
    }),
  );
  expect(await run()).toMatchObject({
    exitCode: 1,
    result: {
      reason: 'permanent-occupant',
      detail: expect.stringContaining('--permanent'),
    },
  });
  expect(await run('--permanent')).toMatchObject({
    exitCode: 0,
    result: { status: 'completed', changed: true },
  });
});

/** The record of a database that is gone: nothing listens on its port. */
async function permanentOccupant(stateRoot: string) {
  const free = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  free.stop(true);
  const declared = await declareExternalOccupant({
    stateRoot,
    occupant: {
      name: 'database',
      port: free.port,
      permanence: 'permanent',
      reason: 'the database of the machine',
      declaredAt: '2026-10-07T00:00:00.000Z',
    },
  });
  if (declared.status !== 'declared') throw new Error('fixture occupant refused');
  return declared.occupant;
}

test('a permanent record goes only when asked for by name and nothing listens on its port', async () => {
  const f = await fixture();
  const expected = await permanentOccupant(f.stateRoot);
  const retire = ExternalOccupantTransitionRequestSchema.parse({
    requestId: randomUUID(),
    expected,
    action: { kind: 'retire' },
  });
  const transition = async (
    permanent: boolean,
    probe: 'free' | 'occupied',
    request = retire,
  ) =>
    await transitionExternalOccupant({
      stateRoot: f.stateRoot,
      request,
      permanent,
      probe: async () => probe,
    });
  const before = await readFile(deploymentReservationFile(f.stateRoot), 'utf8');
  expect(await transition(false, 'free')).toMatchObject({ reason: 'permanent-occupant' });
  expect(await transition(true, 'occupied')).toMatchObject({
    reason: 'port-still-listening',
  });
  expect(
    await transition(true, 'free', {
      ...retire,
      action: { kind: 'transfer', identity, variable: 'PORT' },
    }),
  ).toMatchObject({ reason: 'permanent-occupant' });
  expect(await readFile(deploymentReservationFile(f.stateRoot), 'utf8')).toBe(before);
  expect(await transition(true, 'free')).toMatchObject({
    status: 'completed',
    changed: true,
  });
  const registry = await readDeploymentReservations(f.stateRoot);
  expect(registry.occupants.some((one) => one.port === expected.port)).toBe(false);
  expect(registry.quarantined.map((one) => one.port)).toEqual([expected.port]);
});
async function fixture() {
  const stateRoot = await tempRoot('external-occupant-');
  const declared = await declareExternalOccupant({
    stateRoot,
    occupant: {
      name: 'example',
      port: 41_111,
      permanence: 'until-released',
      reason: 'first adoption',
      declaredAt: '2026-10-07T00:00:00.000Z',
    },
  });
  if (declared.status !== 'declared') throw new Error('fixture occupant refused');
  await declareExternalOccupant({
    stateRoot,
    occupant: { ...declared.occupant, name: 'sibling', port: 41_112 },
  });
  return { stateRoot, expected: declared.occupant };
}

test('retirement requires measured listener absence and quarantines only the exact owner', async () => {
  const f = await fixture();
  const request = ExternalOccupantTransitionRequestSchema.parse({
    requestId: randomUUID(),
    expected: f.expected,
    action: { kind: 'retire' },
  });
  const before = await readFile(deploymentReservationFile(f.stateRoot), 'utf8');
  expect(
    await transitionExternalOccupant({ ...f, request, probe: async () => 'occupied' }),
  ).toMatchObject({ status: 'refused', reason: 'port-still-listening' });
  expect(await readFile(deploymentReservationFile(f.stateRoot), 'utf8')).toBe(before);
  expect(
    await transitionExternalOccupant({
      ...f,
      request,
      probe: async () => {
        throw new Error('no table of sockets');
      },
    }),
  ).toMatchObject({
    status: 'refused',
    reason: 'port-not-measured',
    detail: expect.stringContaining('no table of sockets'),
  });
  expect(
    await transitionExternalOccupant({ ...f, request, probe: async () => 'free' }),
  ).toMatchObject({ status: 'completed', changed: true });
  const registry = await readDeploymentReservations(f.stateRoot);
  expect(registry.occupants.map((one) => one.name)).toEqual(['sibling']);
  expect(registry.quarantined.map((one) => one.port)).toEqual([f.expected.port]);
  expect(await transitionExternalOccupant({ ...f, request })).toMatchObject({
    status: 'completed',
    changed: false,
  });
});

test('transfer is atomic and failed adoption can retry without freeing the listener or its allocation', async () => {
  const f = await fixture();
  const request = ExternalOccupantTransitionRequestSchema.parse({
    requestId: randomUUID(),
    expected: f.expected,
    action: { kind: 'transfer', identity, variable: 'PORT' },
  });
  const [a, b] = await Promise.all([
    transitionExternalOccupant({ ...f, request }),
    transitionExternalOccupant({ ...f, request }),
  ]);
  expect([a, b].map((one) => one.status)).toEqual(['completed', 'completed']);
  expect([a, b].filter((one) => one.status === 'completed' && one.changed)).toHaveLength(
    1,
  );
  const registry = await readDeploymentReservations(f.stateRoot);
  expect(registry.reservations).toHaveLength(1);
  expect(registry.quarantined).toHaveLength(0);
  expect(registry.occupants.map((one) => one.name)).toEqual(['sibling']);
  // A failed build leaves the port assigned, so native first adoption remains idempotent.
  expect(
    await importDeploymentReservation({
      stateRoot: f.stateRoot,
      identity,
      variable: 'PORT',
      port: f.expected.port,
    }),
  ).toMatchObject({ status: 'imported', changed: false });
  expect(
    await transitionExternalOccupant({
      ...f,
      request: {
        ...request,
        action: {
          kind: 'transfer',
          identity: {
            schemaVersion: 1,
            projectId: 'example',
            deploymentId: 'primary',
            environment: 'production',
          },
          variable: 'OTHER',
        },
      },
    }),
  ).toMatchObject({ status: 'refused', reason: 'request-conflict' });
});

test('wrong owner and a concurrent replacement are refused without changing any registry byte', async () => {
  const f = await fixture();
  const request = ExternalOccupantTransitionRequestSchema.parse({
    requestId: randomUUID(),
    expected: f.expected,
    action: { kind: 'retire' },
  });
  const before = await readFile(deploymentReservationFile(f.stateRoot), 'utf8');
  expect(
    await transitionExternalOccupant({
      ...f,
      request: { ...request, expected: { ...f.expected, name: 'foreign' } },
    }),
  ).toMatchObject({ status: 'refused', reason: 'occupant-changed' });
  expect(await readFile(deploymentReservationFile(f.stateRoot), 'utf8')).toBe(before);
  const registry = await readDeploymentReservations(f.stateRoot);
  await writeDeploymentReservationRegistryUnderLock(f.stateRoot, {
    ...registry,
    revision: registry.revision + 1,
    occupants: registry.occupants.map((one) =>
      one.port === f.expected.port
        ? { ...one, declaredAt: '2026-10-07T01:00:00.000Z' }
        : one,
    ),
  });
  const replaced = await readFile(deploymentReservationFile(f.stateRoot), 'utf8');
  expect(await transitionExternalOccupant({ ...f, request })).toMatchObject({
    status: 'refused',
    reason: 'occupant-changed',
  });
  expect(await readFile(deploymentReservationFile(f.stateRoot), 'utf8')).toBe(replaced);
});

test('a stale successful request cannot change a later occupant', async () => {
  const f = await fixture();
  const request = ExternalOccupantTransitionRequestSchema.parse({
    requestId: randomUUID(),
    expected: f.expected,
    action: { kind: 'retire' },
  });
  await transitionExternalOccupant({ ...f, request, probe: async () => 'free' });
  await declareExternalOccupant({
    stateRoot: f.stateRoot,
    occupant: { ...f.expected, name: 'replacement' },
  });
  const before = await readFile(deploymentReservationFile(f.stateRoot), 'utf8');
  expect(await transitionExternalOccupant({ ...f, request })).toMatchObject({
    status: 'refused',
    reason: 'reservation-changed',
  });
  expect(await readFile(deploymentReservationFile(f.stateRoot), 'utf8')).toBe(before);
});
