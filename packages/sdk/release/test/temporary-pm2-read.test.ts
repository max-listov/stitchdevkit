import { expect, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  Pm2TemporaryProcessPageSchema,
  Pm2TemporaryProcessReadInputSchema,
} from '../src/node/read/pm2-temporary-contract.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { readNodeTargets } from '../src/node/read/targets-read.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  completedTemporaryEvidence,
  temporaryAttempt,
  temporaryHistoryFixture,
  temporaryIdentity,
} from './fixtures/temporary-pm2.ts';

const request = (after: string | null = null, limit = 100) => ({
  identity: temporaryIdentity,
  processNames: ['overlap-west'],
  after,
  limit,
});

test('the wire contract refuses an unbound retirement and duplicate requested names', async () => {
  const f = await temporaryHistoryFixture([
    temporaryAttempt(await completedTemporaryEvidence()),
  ]);
  const page = (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
    .temporaryProcesses;
  if (page?.status !== 'ok') throw new Error('expected native retirement');
  expect(Pm2TemporaryProcessPageSchema.safeParse(page).success).toBe(true);
  const record = page.records[0];
  if (!record) throw new Error('expected registration');
  expect(
    Pm2TemporaryProcessPageSchema.safeParse({
      ...page,
      records: [{ ...record, registration: null, registrationId: null }],
    }).success,
  ).toBe(false);
  expect(
    Pm2TemporaryProcessPageSchema.safeParse({
      ...page,
      records: [{ ...record, originalDeletion: 'not-established' }],
    }).success,
  ).toBe(false);
  expect(
    Pm2TemporaryProcessReadInputSchema.safeParse({
      ...request(),
      processNames: ['overlap-west', 'overlap-west'],
    }).success,
  ).toBe(false);
});

test('two completed registrations with the same name and SHA retain distinct identities across resident restart', async () => {
  const first = temporaryAttempt(await completedTemporaryEvidence(3, 1000));
  const second = temporaryAttempt(await completedTemporaryEvidence(11, 2000));
  const f = await temporaryHistoryFixture([first, second]);
  const profileFile = path.join(f.root, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture',
      environment: 'production',
      stateRoot: f.stateRoot,
    }),
  );
  const socketPath = path.join(f.root, 'resident.sock');
  const call = async (after: string | null) => {
    const client = createNodeReadOnlyClient({
      delivery: createLocalResidentNodeReadDelivery({ socketPath }),
    });
    const result = await client.call(
      nodeReadRequest({
        operation: 'node-targets-read',
        temporaryProcesses: request(after, 1),
      }),
    );
    if (
      result.status !== 'supported' ||
      result.response.status !== 'ok' ||
      result.response.operation !== 'node-targets-read' ||
      !result.response.result.temporaryProcesses
    )
      throw new Error(
        `temporary PM2 resident response missing: ${JSON.stringify(result)}`,
      );
    return result.response.result.temporaryProcesses;
  };
  let service = await startResidentNodeReadService({ profileFile, socketPath });
  let cursor: string | null = null;
  let registrationId: string | null = null;
  try {
    const page = await call(null);
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('expected first page');
    expect(page.records[0]).toMatchObject({
      processName: 'overlap-west',
      state: 'retired',
      originalDeletion: 'observed-after-cleanup',
    });
    expect(page.complete).toBe(false);
    cursor = page.nextCursor;
    registrationId = page.records[0]?.registrationId ?? null;
  } finally {
    await service.close();
  }
  service = await startResidentNodeReadService({ profileFile, socketPath });
  try {
    const page = await call(cursor);
    if (page.status !== 'ok') throw new Error('expected second page after restart');
    expect(page.complete).toBe(true);
    expect(page.records).toHaveLength(1);
    expect(page.records[0]?.registrationId).not.toBe(registrationId);
    expect(page.records[0]?.attemptId).toBe(second.attemptId);
  } finally {
    await service.close();
  }
});

test('missing names, uninstrumented history and corrupt archives never mean retired', async () => {
  const old = temporaryAttempt();
  const f = await temporaryHistoryFixture([old]);
  const read = async () =>
    (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
      .temporaryProcesses;
  expect(
    (
      await readNodeTargets(f.catalogFile, {
        temporaryProcesses: { ...request(), processNames: ['service'] },
      })
    ).temporaryProcesses,
  ).toMatchObject({ status: 'unavailable', reason: 'permanent-target' });
  expect(await read()).toMatchObject({
    status: 'unavailable',
    reason: 'history-incomplete',
  });
  await f.store(temporaryAttempt(await completedTemporaryEvidence()));
  const page = await read();
  expect(page?.status).toBe('ok');
  await writeFile(path.join(f.attemptsRoot, 'bad.json'), '{bad');
  expect(await read()).toMatchObject({
    status: 'unavailable',
    reason: 'history-corrupt',
  });
});

test('process proofs an earlier engine archived are read as history, and an archive that does not parse is refused by its path', async () => {
  const f = await temporaryHistoryFixture([
    temporaryAttempt(await completedTemporaryEvidence()),
  ]);
  const read = async () =>
    (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
      .temporaryProcesses;
  expect((await read())?.status).toBe('ok');
  /* The shape a November engine wrote: resources v1, no `released` closure, quiescence v1. */
  const at = new Date().toISOString();
  const inspection = {
    surface: 'inactive',
    processes: { service: 'stopped' },
    details: 'quiet',
  };
  const historic = {
    ...temporaryAttempt(),
    database: {
      mode: 'executed',
      strategy: 'maintenance',
      stageEntered: true,
      pendingDetected: true,
      pendingFingerprint: '1'.repeat(64),
      migrationsApplied: true,
      seedExecuted: false,
      mutationPossible: true,
      maintenance: {
        capabilityId: 'maint',
        status: 'verified',
        processes: ['service'],
        pendingMigrations: ['001.sql'],
        compatibility: [{ migration: '001.sql', basis: 'sql-scan', reason: null }],
        initialInspection: inspection,
        lastInspection: inspection,
        backup: { id: 'backup', digest: '2'.repeat(64) },
        startedAt: at,
        updatedAt: at,
        interruptionStartedAt: at,
        interruptionFinishedAt: at,
        interruptionMs: 0,
        mutationStartedAt: at,
        failure: null,
        processQuiescence: {
          schema: 'pm2-maintenance-quiescence/v1',
          entries: {
            service: {
              resources: { schema: 'pm2-predecessor-resources/v1', members: [] },
              stop: {},
            },
          },
        },
      },
    },
  };
  await writeFile(
    path.join(f.attemptsRoot, `${historic.sha}-${historic.attemptId}.json`),
    JSON.stringify(historic),
  );
  expect((await read())?.status).toBe('ok');
  /* A v2 proof judged by earlier stop rules is history too: the archive does not judge it again. */
  const earlierRules = {
    ...historic,
    attemptId: '00000000-0000-4000-8000-0000000000ab',
    database: {
      ...historic.database,
      maintenance: {
        ...historic.database.maintenance,
        processQuiescence: {
          schema: 'pm2-maintenance-quiescence/v2',
          digest: '3'.repeat(64),
        },
      },
    },
  };
  await writeFile(
    path.join(f.attemptsRoot, `${earlierRules.sha}-${earlierRules.attemptId}.json`),
    JSON.stringify(earlierRules),
  );
  expect((await read())?.status).toBe('ok');
  /* What an attempt states as facts is still held to the contract, and a refusal names the file. */
  const unreadable = {
    ...historic,
    attemptId: '00000000-0000-4000-8000-0000000000aa',
    database: {
      ...historic.database,
      maintenance: { ...historic.database.maintenance, status: 'half-done' },
    },
  };
  const unreadableFile = path.join(
    f.attemptsRoot,
    `${unreadable.sha}-${unreadable.attemptId}.json`,
  );
  await writeFile(unreadableFile, JSON.stringify(unreadable));
  const logged: string[] = [];
  const errors = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(
      args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '),
    );
  });
  try {
    expect(await read()).toMatchObject({
      status: 'unavailable',
      reason: 'history-corrupt',
    });
  } finally {
    errors.mockRestore();
  }
  expect(logged.join('\n')).toContain(`temporary-pm2-history-corrupt: ${unreadableFile}`);
});

test('a running attempt exposes the exact metadata checkpoint and an ordinary verify is not a second creation', async () => {
  const evidence = await completedTemporaryEvidence();
  const attempt = temporaryAttempt(evidence);
  const running = ReleaseAttemptSchema.parse({
    ...attempt,
    status: 'running',
    finishedAt: null,
    processActivation: null,
  });
  const f = await temporaryHistoryFixture([running]);
  const release = path.join(f.runtimeRoot, 'releases', attempt.sha);
  await mkdir(release, { recursive: true });
  await writeFile(
    path.join(release, '.release.json'),
    JSON.stringify({ processActivation: attempt.processActivation }),
  );
  expect(
    (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
      .temporaryProcesses,
  ).toMatchObject({ status: 'ok', records: [{ attemptId: attempt.attemptId }] });
  await f.store(attempt);
  const verify = ReleaseAttemptSchema.parse({
    ...attempt,
    command: 'verify',
    attemptId: crypto.randomUUID(),
  });
  await f.store(verify);
  const page = (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
    .temporaryProcesses;
  expect(page).toMatchObject({ status: 'ok' });
  if (page?.status !== 'ok') throw new Error('expected retained creation');
  expect(page.records).toHaveLength(1);
});

test('wrong attempt identity and a modified page are refused explicitly', async () => {
  const first = temporaryAttempt(await completedTemporaryEvidence());
  const f = await temporaryHistoryFixture([first]);
  const initial = (
    await readNodeTargets(f.catalogFile, { temporaryProcesses: request(null, 1) })
  ).temporaryProcesses;
  if (initial?.status !== 'ok') throw new Error('expected source page');
  expect(
    (
      await readNodeTargets(f.catalogFile, {
        temporaryProcesses: request(`ptp1_${'0'.repeat(64)}_0`, 1),
      })
    ).temporaryProcesses,
  ).toMatchObject({ status: 'stale-cursor' });
  await f.store(
    ReleaseAttemptSchema.parse({
      ...first,
      observation: { ...temporaryIdentity, projectId: 'foreign' },
    }),
  );
  expect(
    (await readNodeTargets(f.catalogFile, { temporaryProcesses: request() }))
      .temporaryProcesses,
  ).toMatchObject({ status: 'unavailable', reason: 'history-conflicting' });
});
