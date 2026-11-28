import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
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
import { preparePm2Readback } from './port-pm2-fixture.ts';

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
  'pm2-port': 'serving-process-mismatch',
  'pm2-unbound': 'serving-process-mismatch',
  foreign: 'port-owned',
  occupant: 'port-owned',
  lease: 'port-owned',
  quarantine: 'port-owned',
  duplicate: 'ambiguous-ownership',
  'not-allocated': 'not-an-allocated-placement',
};
for (const [fault, reason] of Object.entries(refusalReasons)) {
  test(`recovery refuses ${fault} before partial correction`, async () => {
    const f = await portNativeFixture();
    let project = f.project;
    const request = { ...f.request };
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
    if (fault === 'pm2-port' || fault === 'pm2-unbound') {
      const readback = await preparePm2Readback(f);
      const [app] = readback.apps;
      if (!app) throw new Error('PM2 fixture app missing');
      if (fault === 'pm2-port') app.pm2_env.API_PORT = '41000';
      if (fault === 'pm2-unbound') {
        delete app.pm2_env.DEVKIT_RELEASE_SHA;
        delete app.pm2_env.DEVKIT_RELEASE_ROOT;
      }
      await writeFile(readback.file, JSON.stringify(readback.apps));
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
