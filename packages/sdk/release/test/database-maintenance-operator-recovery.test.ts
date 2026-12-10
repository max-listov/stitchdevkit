import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, fileSha256 } from 'stitchdevkit';
import { DatabaseMaintenanceOperatorValidationSchema } from '../src/deployment/database-maintenance-recovery-contract.ts';
import { readRecoveredMaintenanceEvidence } from '../src/engine/database-maintenance-recovery-store.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  previewServingDatabaseMaintenanceRecovery,
  recoverServingDatabaseMaintenance,
} from '../src/transports/database-maintenance-recovery.ts';
import { maintenanceCommandRefusalFixture } from './fixtures/maintenance-command-refusal.ts';

import { maintenanceRecoveryTransport } from './fixtures/maintenance-recovery-transport.ts';
import { maintenanceVerificationEntrypoint } from './fixtures/maintenance-verification-config.ts';

const { invoke, result, revise, state, refusedCommand } =
  maintenanceCommandRefusalFixture();

async function restoredOperatorFixture() {
  const f = await refusedCommand();
  await writeFile(
    f.config.stateFile,
    JSON.stringify({
      ...(await state(f)),
      surface: 'inactive',
      processes: { [f.config.process.name]: 'running' },
    }),
  );
  const relativePath = `private/operator-recovery/${crypto.randomUUID()}/receipt.json`;
  const file = path.join(f.runtimeRoot, 'state', relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  const receipt = {
    operationId: crypto.randomUUID(),
    failedSha: f.sha,
    servingSha: f.servingSha,
    maintenanceDigest: await fileSha256(f.maintenance),
    manifestDigest: f.failure.maintenance.backup?.digest,
    status: 'predecessor-restored',
    authorization: 'owner-authorized',
    finishedAt: new Date().toISOString(),
  };
  await writeFile(file, JSON.stringify(receipt));
  const digest = await fileSha256(file);
  const recover = (
    dryRun = false,
    selectedDigest = digest,
    selectedPath = relativePath,
    selectedAttempt = f.failure.attempt.attemptId,
  ) =>
    invoke(f, 'recover-database-maintenance', [
      '--sha',
      f.sha,
      '--attempt',
      selectedAttempt,
      '--serving-sha',
      f.servingSha,
      '--acknowledge-operator-recovery',
      '--operator-receipt',
      selectedPath,
      '--operator-receipt-sha256',
      selectedDigest,
      ...(dryRun ? ['--dry-run'] : []),
    ]);
  return { ...f, file, receipt, relativePath, digest, recover };
}

test('records a completed operator restoration without a late baseline or runtime effects, then admits a new release', async () => {
  const f = await restoredOperatorFixture();
  try {
    // This backup intentionally lacks a second database baseline. It cannot prove equality.
    await writeFile(
      f.configFile,
      JSON.stringify({
        ...f.config,
        fault: 'no-unchanged',
        process: { ...f.config.process, outputs: ['dist/new-native-runtime-layout'] },
      }),
    );
    const before = canonicalJson(await state(f));
    const originalBackupDigest = await fileSha256(
      f.failure.maintenance.backup?.id ?? 'missing-backup',
    );
    const originalDatabaseDigest = await fileSha256(f.config.databaseFile);
    const servingMetadata = path.join(
      f.runtimeRoot,
      'releases',
      f.servingSha,
      '.release.json',
    );
    const servingMetadataDigest = await fileSha256(servingMetadata);
    const eventsBefore = (await readFile(f.config.eventsFile, 'utf8')).split('\n');
    const verification = path.join(
      f.runtimeRoot,
      'state',
      f.project.verificationReportFile,
    );
    const verifiedBefore = await fileSha256(verification);
    const transport = await maintenanceRecoveryTransport(f);
    const request = {
      config: {
        project: f.project,
        projectRoot: f.publisherRoot,
        runnerEntrypoint: maintenanceVerificationEntrypoint(),
        artifactRoot: path.join(f.root, 'artifact'),
      },
      sha: f.sha,
      servingSha: f.servingSha,
      attemptId: f.failure.attempt.attemptId,
      operatorRecovery: { receipt: f.relativePath, sha256: f.digest },
      executables: transport,
    };
    const preview = await previewServingDatabaseMaintenanceRecovery(request);
    if (!('databaseMaintenanceRecoveryPreview' in preview))
      throw new Error('Expected an operator preview');
    expect(
      preview.databaseMaintenanceRecoveryPreview.operatorValidation?.databaseEquality,
    ).toBe('not-established');
    expect(
      preview.databaseMaintenanceRecoveryPreview.unchangedValidation,
    ).toBeUndefined();
    expect(await fileSha256(verification)).toBe(verifiedBefore);
    expect(canonicalJson(await state(f))).toBe(before);
    const recovered = await recoverServingDatabaseMaintenance(request);
    if (!('databaseMaintenanceRecovery' in recovered))
      throw new Error('Expected a recovery receipt');
    const receipt = recovered.databaseMaintenanceRecovery;
    expect(
      DatabaseMaintenanceOperatorValidationSchema.parse(receipt.database).operatorReceipt
        .digest,
    ).toBe(f.digest);
    expect(receipt.maintenance?.recovery).toBe('operator-restored');
    const again = await recoverServingDatabaseMaintenance(request);
    if (!('databaseMaintenanceRecovery' in again))
      throw new Error('Expected the existing receipt');
    expect(again.databaseMaintenanceRecovery.digest).toBe(receipt.digest);
    expect(await fileSha256(servingMetadata)).toBe(servingMetadataDigest);
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: f.sha,
      project: f.project,
    });
    expect((await readRecoveredMaintenanceEvidence(options))?.recovery).toBe(
      'operator-restored',
    );
    const originalOperatorBytes = await readFile(f.file);
    await writeFile(f.file, '{}');
    await expect(readRecoveredMaintenanceEvidence(options)).rejects.toThrow(
      'Operator recovery receipt changed',
    );
    expect((await f.recover()).code).toBe(1);
    await writeFile(f.file, originalOperatorBytes);

    expect(receipt.maintenance?.interruptionFinishedAt).toBe(f.receipt.finishedAt);
    expect(canonicalJson(await state(f))).toBe(before);
    await f.assertSourcesUnchanged();
    expect(await fileSha256(f.failure.maintenance.backup?.id ?? 'missing-backup')).toBe(
      originalBackupDigest,
    );
    expect(await fileSha256(f.config.databaseFile)).toBe(originalDatabaseDigest);
    const eventsAfter = (await readFile(f.config.eventsFile, 'utf8'))
      .split('\n')
      .slice(eventsBefore.length);
    for (const event of [
      'enter',
      'quiesce',
      'backup',
      'recover-before-mutation',
      'exit',
      'activate',
    ])
      expect(eventsAfter).not.toContain(event);
    await writeFile(f.configFile, JSON.stringify(f.config));
    const oldCandidate = await invoke(f);
    expect(oldCandidate.code).toBe(1);
    expect(oldCandidate.stderr).toContain('release a new SHA with its own backup');
    await f.assertSourcesUnchanged();
    const next = await revise(f, 'new migration after authorized external recovery');
    await writeFile(next.configFile, JSON.stringify({ ...next.config, fault: 'none' }));
    const released = await invoke(next);
    if (released.code !== 0) throw new Error(released.stderr);
    expect((await result(next)).attempt.status).toBe('verified');
    expect((await state(next)).migrations).toBe(1);
  } finally {
    await f.close();
  }
}, 40000);

test('operator acknowledgement refuses fault, tampering, and live-surface controls without mutating runtime state', async () => {
  const f = await restoredOperatorFixture();
  try {
    const initialConfig = await readFile(f.configFile, 'utf8');
    const initialReceipt = await readFile(f.file, 'utf8');
    const initialState = await readFile(f.config.stateFile, 'utf8');
    const before = canonicalJson(await state(f));
    const recoveryDir = path.join(
      f.runtimeRoot,
      'state/runtime/database-maintenance-recovery',
    );

    for (const fault of ['no-operator', 'operator-source', 'operator-drift', 'public']) {
      try {
        await writeFile(f.configFile, JSON.stringify({ ...f.config, fault }));
        const refused = await f.recover();
        expect(refused.code).toBe(1);
        expect(refused.stderr.length).toBeGreaterThan(0);
        expect(canonicalJson(await state(f))).toBe(before);
        await f.assertSourcesUnchanged();
      } finally {
        await writeFile(f.configFile, initialConfig);
        await rm(recoveryDir, { recursive: true, force: true });
      }
    }

    expect((await f.recover(false, 'f'.repeat(64))).stderr).toContain(
      'receipt digest differs',
    );
    expect(
      (await f.recover(false, f.digest, 'private/../operator-recovery/receipt.json'))
        .stderr,
    ).toContain('canonical private receipt path');
    const otherAttemptId = crypto.randomUUID();
    const otherAttemptFile = path.join(
      path.dirname(f.archive),
      `${f.sha}-${otherAttemptId}.json`,
    );
    try {
      await writeFile(otherAttemptFile, await readFile(f.archive));
      const otherAttempt = await f.recover(
        false,
        f.digest,
        f.relativePath,
        otherAttemptId,
      );
      expect(otherAttempt.code).toBe(1);
      expect(otherAttempt.stderr).toContain(
        'original failed attempt does not identify this maintenance generation',
      );
    } finally {
      await rm(otherAttemptFile, { force: true });
    }
    try {
      for (const patch of [
        { failedSha: 'f'.repeat(40) },
        { authorization: 'unapproved' },
      ]) {
        await writeFile(f.file, JSON.stringify({ ...f.receipt, ...patch }));
        const refusal = await f.recover(false, await fileSha256(f.file));
        expect(refusal.code).toBe(1);
      }
      expect(canonicalJson(await state(f))).toBe(before);
      await f.assertSourcesUnchanged();
    } finally {
      await writeFile(f.file, initialReceipt);
      await rm(recoveryDir, { recursive: true, force: true });
    }

    const parsedBefore = await state(f);
    try {
      for (const changed of [
        { ...parsedBefore, surface: 'active' },
        { ...parsedBefore, processes: { [f.config.process.name]: 'stopped' } },
      ]) {
        await writeFile(f.config.stateFile, JSON.stringify(changed));
        expect((await f.recover()).code).toBe(1);
        expect(canonicalJson(await state(f))).toBe(canonicalJson(changed));
      }
      await f.assertSourcesUnchanged();
    } finally {
      await writeFile(f.config.stateFile, initialState);
    }
  } finally {
    await f.close();
  }
}, 40000);
