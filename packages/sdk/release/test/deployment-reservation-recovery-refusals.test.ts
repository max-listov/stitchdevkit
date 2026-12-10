import { afterEach, beforeAll, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { declareExternalOccupant } from '../src/deployment/external-occupant-declaration.ts';
import { recoverDeploymentReservations } from '../src/deployment/reservation-recovery.ts';
import { readReservationRecoveryJournal } from '../src/deployment/reservation-recovery-journal.ts';
import { deploymentReservationRecoveryReceiptFile } from '../src/deployment/reservation-recovery-receipt.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { importDeploymentReservation } from '../src/deployment/reservations.ts';
import { ReleaseProcessSnapshotMapSchema } from '../src/process/process-binding.ts';
import { acquireRuntimePortLease } from '../src/runtime/port-lease.ts';
import { portNativeFixture } from './port-native-fixture.ts';
import { reservationRecoveryArgs, runPortNative } from './port-native-runner.ts';

const refusalReasons: Record<string, string> = {
  digest: 'stale-registry: digest differs',
  revision: 'stale-registry: revision differs',
  identity: 'runtime-ownership-mismatch',
  sha: 'Fresh verification expected',
  passport: 'serving-declaration-mismatch',
  environment: 'serving-environment-mismatch',
  process: 'serving-process-mismatch',
  'live-port': 'serving-port-mismatch',
  'unknown-port': 'serving-environment-mismatch',
  'foreign-binding': 'serving-process-mismatch',
  'process-sha': 'serving-process-mismatch',
  noncanonical: 'serving-process-mismatch',
  stopped: 'serving-process-mismatch',
  foreign: 'port-owned',
  occupant: 'port-owned',
  lease: 'port-owned',
  quarantine: 'port-owned',
  duplicate: 'ambiguous-ownership',
  'not-allocated': 'not-an-allocated-placement',
};

type PortFixture = Awaited<ReturnType<typeof portNativeFixture>>;

interface BaselineSnapshot {
  passportPath: string;
  passport: Buffer;
  environment: Buffer;
  snapshots: Buffer;
  registry: Buffer;
}

let sharedFixture: PortFixture | null = null;
let baseline: BaselineSnapshot | null = null;

beforeAll(async () => {
  const f = await portNativeFixture({ lifetime: 'file' });
  const passportPath = path.join(f.runtimeRoot, 'releases', f.sha, '.passport.json');
  const [passport, environment, snapshots, registry] = await Promise.all([
    readFile(passportPath),
    readFile(f.environmentFile),
    readFile(f.config.snapshotsFile),
    readFile(f.file),
  ]);
  sharedFixture = f;
  baseline = { passportPath, passport, environment, snapshots, registry };
}, 120_000);

afterEach(async () => {
  if (!sharedFixture || !baseline) return;
  const f = sharedFixture;
  const saved = baseline;
  await Promise.all([
    writeFile(saved.passportPath, saved.passport),
    writeFileExactMode(f.environmentFile, saved.environment, { mode: 0o600 }),
    writeFile(f.config.snapshotsFile, saved.snapshots),
    writeFile(f.file, saved.registry),
    rm(path.join(f.stateRoot, 'external-occupants.json'), { force: true }),
    rm(path.join(f.stateRoot, 'runtime-port-leases.json'), { force: true }),
  ]);
  const [passportNow, environmentNow, snapshotsNow, registryNow] = await Promise.all([
    readFile(saved.passportPath),
    readFile(f.environmentFile),
    readFile(f.config.snapshotsFile),
    readFile(f.file),
  ]);
  expect(passportNow.equals(saved.passport)).toBe(true);
  expect(environmentNow.equals(saved.environment)).toBe(true);
  expect(snapshotsNow.equals(saved.snapshots)).toBe(true);
  expect(registryNow.equals(saved.registry)).toBe(true);
});

for (const [fault, reason] of Object.entries(refusalReasons)) {
  test(`recovery refuses ${fault} before partial correction`, async () => {
    if (!sharedFixture) throw new Error('Shared port native fixture missing');
    const f = sharedFixture;
    let project = f.project;
    const request = { ...f.request, requestId: randomUUID() };
    if (fault === 'digest') request.expectedDigest = 'f'.repeat(64);
    if (fault === 'revision') request.expectedRevision += 1;
    if (fault === 'identity') project = { ...project, id: 'foreign' };
    if (fault === 'sha') request.sha = 'f'.repeat(40);
    if (fault === 'passport')
      await writeFile(
        path.join(f.runtimeRoot, 'releases', f.sha, '.passport.json'),
        JSON.stringify({ identity: { repositoryId: 'foreign' }, domain: { sites: [] } }),
      );
    if (fault === 'environment')
      await writeFileExactMode(f.environmentFile, 'API_PORT=41000\nPORT=41001\n', {
        mode: 0o600,
      });
    if (
      [
        'environment',
        'live-port',
        'unknown-port',
        'foreign-binding',
        'process-sha',
        'noncanonical',
        'stopped',
      ].includes(fault)
    ) {
      const snapshots = ReleaseProcessSnapshotMapSchema.parse(
        JSON.parse(await readFile(f.config.snapshotsFile, 'utf8')),
      );
      const value = snapshots['fixture-api'];
      if (!value?.releaseEnvironment) throw new Error('Fixture environment missing');
      const environment = value.releaseEnvironment;
      if (fault === 'environment') delete value.releaseEnvironment;
      if (fault === 'live-port') environment.API_PORT = '41000';
      if (fault === 'unknown-port') delete environment.API_PORT;
      if (fault === 'foreign-binding')
        environment.DEVKIT_RELEASE_ROOT = path.join(f.root, 'foreign');
      if (fault === 'process-sha') value.releaseSha = 'f'.repeat(40);
      if (fault === 'noncanonical') value.definitionCanonical = false;
      if (fault === 'stopped') {
        value.status = 'stopped';
        value.pid = 0;
      }
      await writeFile(f.config.snapshotsFile, JSON.stringify(snapshots));
    }
    if (fault === 'process') await writeFile(f.config.snapshotsFile, '{}');
    if (fault === 'foreign')
      await importDeploymentReservation({
        stateRoot: f.stateRoot,
        identity: { ...f.identity, projectId: 'foreign' },
        variable: 'FOREIGN',
        port: 3065,
      });
    if (fault === 'occupant')
      await declareExternalOccupant({
        stateRoot: f.stateRoot,
        occupant: {
          name: 'foreign',
          port: 3065,
          reason: 'stopped owner',
          permanence: 'permanent',
        },
      });
    if (fault === 'lease')
      await acquireRuntimePortLease({
        stateRoot: f.stateRoot,
        operationId: randomUUID(),
        definitionId: 'foreign',
        actionId: 'serve',
        binding: 'http',
        requestedPort: 3065,
        ttlMs: 1000,
      });
    if (['quarantine', 'duplicate', 'not-allocated'].includes(fault)) {
      const registry = await readDeploymentReservations(f.stateRoot);
      if (fault === 'quarantine')
        registry.quarantined.push({ port: 3065, releasedAt: new Date().toISOString() });
      if (fault === 'duplicate' && registry.reservations[0])
        registry.reservations.push({ ...registry.reservations[0] });
      if (fault === 'not-allocated' && registry.reservations[0])
        registry.reservations[0].port = 5000;
      await writeFile(f.file, JSON.stringify(registry));
    }
    if (
      [
        'foreign',
        'occupant',
        'lease',
        'quarantine',
        'duplicate',
        'not-allocated',
      ].includes(fault)
    ) {
      const bytes = await readFile(f.file, 'utf8');
      request.expectedRevision = JSON.parse(bytes).revision;
      request.expectedDigest = createHash('sha256').update(bytes).digest('hex');
    }
    const before = await readFile(f.file, 'utf8');
    await expect(
      recoverDeploymentReservations({ project, request, nodeContext: f.nodeContext }),
    ).rejects.toThrow(reason);
    expect(await readFile(f.file, 'utf8')).toBe(before);
    expect(
      await readReservationRecoveryJournal(f.stateRoot, request.requestId),
    ).toBeNull();
    expect(
      await Bun.file(
        deploymentReservationRecoveryReceiptFile(f.stateRoot, request.requestId),
      ).exists(),
    ).toBe(false);
    if (fault !== 'identity') {
      const result = await runPortNative(f, reservationRecoveryArgs({ ...f, request }));
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(await readFile(f.file, 'utf8')).toBe(before);
      expect(
        await readReservationRecoveryJournal(f.stateRoot, request.requestId),
      ).toBeNull();
      expect(
        await Bun.file(
          deploymentReservationRecoveryReceiptFile(f.stateRoot, request.requestId),
        ).exists(),
      ).toBe(false);
    }
  }, 120_000);
}
