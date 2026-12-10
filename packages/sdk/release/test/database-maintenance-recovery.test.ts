import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, fileSha256, GitShaSchema } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  DatabaseMaintenanceRecoveryReceiptSchema,
  DatabaseMaintenanceRecoveryValidationSchema,
} from '../src/deployment/database-maintenance-recovery-contract.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { databaseMaintenanceHasMigrated } from '../src/engine/database-maintenance-state.ts';
import { RehearsalReceiptSchema } from '../src/engine/evidence-schema.ts';
import { pathExists } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { parseDatabaseMaintenanceRecoveryArguments } from '../src/runner/runner-database-maintenance-recovery.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';

async function failedFixture() {
  const f = await fixture('local');
  const failed = await invoke(f);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain('returned 503');
  const initial = await result(f);
  expect(initial.maintenance.status).toBe('manual-required');
  const stateRoot = path.join(f.runtimeRoot, 'state');
  const archive = path.join(
    stateRoot,
    'runtime/attempts',
    `${f.sha}-${initial.attempt.attemptId}.json`,
  );
  const maintenance = path.join(
    stateRoot,
    'runtime/database-maintenance',
    `${f.sha}.json`,
  );
  const hashes = {
    attempt: await fileSha256(archive),
    maintenance: await fileSha256(maintenance),
  };
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
  return { ...f, initial, stateRoot, archive, maintenance, hashes };
}

async function recover(
  f: Awaited<ReturnType<typeof failedFixture>>,
  attemptId = f.initial.attempt.attemptId,
) {
  return invoke(f, 'recover-database-maintenance', [
    '--sha',
    f.sha,
    '--attempt',
    attemptId,
  ]);
}

async function recoveredReceipt(f: Awaited<ReturnType<typeof failedFixture>>) {
  const root = path.join(f.stateRoot, 'runtime/database-maintenance-recovery');
  const pointer: unknown = JSON.parse(
    await readFile(path.join(root, `${f.sha}.json`), 'utf8'),
  );
  if (
    typeof pointer !== 'object' ||
    pointer === null ||
    typeof Reflect.get(pointer, 'recoveryId') !== 'string'
  )
    throw new Error('Recovery pointer missing');
  const id = Reflect.get(pointer, 'recoveryId');
  if (typeof id !== 'string') throw new Error('Recovery identifier missing');
  const file = path.join(root, 'receipts', `${id}.json`);
  return {
    file,
    receipt: DatabaseMaintenanceRecoveryReceiptSchema.parse(
      JSON.parse(await readFile(file, 'utf8')),
    ),
  };
}

const { fixture, invoke, result } = maintenanceNativeFixture();

type FailedMaintenanceFixture = Awaited<ReturnType<typeof failedFixture>>;

async function assertTamperedRecoveryInvalidatesVerify(
  f: FailedMaintenanceFixture,
): Promise<void> {
  const { file, receipt } = await recoveredReceipt(f);
  const originalReceipt = await readFile(file, 'utf8');
  const originalArchive = await readFile(f.archive, 'utf8');
  try {
    await writeFile(file, JSON.stringify({ ...receipt, digest: '0'.repeat(64) }));
    const verify = await invoke(f, 'verify');
    expect(verify.code).toBe(1);
    expect(verify.stderr).toContain('digest changed');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
  } finally {
    await writeFile(file, originalReceipt);
  }
  try {
    await writeFile(f.archive, `${originalArchive}\n`);
    const verification = await invoke(f, 'verify');
    expect(verification.code).toBe(1);
    expect(verification.stderr).toContain('source evidence changed');
  } finally {
    await writeFile(f.archive, originalArchive);
  }
}

async function assertGcRetiresRepairedMaintenance(
  f: FailedMaintenanceFixture,
): Promise<void> {
  const originalRoot = path.join(f.runtimeRoot, 'releases', f.sha);
  const metadataFile = path.join(originalRoot, '.release.json');
  const metadata = await readFile(metadataFile);
  await unlink(metadataFile);
  const incomplete = await recover(f);
  expect(incomplete.code).toBe(1);
  expect(incomplete.stderr).toContain('managed file not found');
  await writeFile(metadataFile, metadata);
  const retry = await recover(f);
  if (retry.code !== 0) throw new Error(retry.stderr);
  const { receipt } = await recoveredReceipt(f);
  const recoveryRoot = path.join(f.stateRoot, 'runtime/database-maintenance-recovery');
  const snapshot = path.join(
    recoveryRoot,
    'sources',
    f.sha,
    `${receipt.source.metadataDigest}.json`,
  );
  expect(await readFile(snapshot)).toEqual(metadata);

  const release = async (revision: string) => {
    await writeFile(path.join(f.publisherRoot, 'next.txt'), revision);
    await git(f.publisherRoot, 'add', 'next.txt');
    await git(f.publisherRoot, 'commit', '-m', revision);
    const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
    await git(f.publisherRoot, 'push', 'origin', 'main');
    await git(f.repositoryRoot, 'fetch', f.publisherRoot, 'main:main');
    await writeFile(f.configFile, JSON.stringify({ ...f.config, sha, fault: 'none' }));
    return sha;
  };

  // retainedReleases is 2, so two subsequent releases evict f.sha from the retention window.
  let sha = f.sha;
  for (let index = 0; index < 2; index += 1) {
    sha = await release(`next revision ${index}`);
    const next = await invoke({ ...f, sha });
    if (next.code !== 0) throw new Error(next.stderr);
    if (index === 0) {
      const after = await result(f);
      expect(after.attempt.status).toBe('verified');
      expect(after.attempt.sha).toBe(sha);
      expect(after.state.migrations).toBe(1);
      expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
    }
  }

  /* Negative control: kept metadata that no longer matches its receipt proves no end, so the record stays and admission refuses. */
  await writeFile(snapshot, `${metadata.toString()}\n`);
  const unproven = await invoke({ ...f, sha }, 'gc');
  if (unproven.code !== 0) throw new Error(unproven.stderr);
  expect(await pathExists(originalRoot)).toBeFalse();
  expect(unproven.stdout).not.toContain('retired the database maintenance record');
  expect(await pathExists(f.maintenance)).toBeTrue();
  sha = await release('revision against a changed snapshot');
  const corrupt = await invoke({ ...f, sha });
  expect(corrupt.code).toBe(1);
  expect(corrupt.stderr).toContain('source evidence changed');

  /* The kept metadata proves the end again: record and proof leave with the build. */
  await writeFile(snapshot, metadata);
  sha = await release('revision with the kept metadata restored');
  const admitted = await invoke({ ...f, sha });
  if (admitted.code !== 0) throw new Error(admitted.stderr);
  /* No release after the repair ran the migration again. */
  expect((await result(f)).state.migrations).toBe(1);
  /* A failed recovery's receipt of the same release, and metadata kept for a release with no record at all. */
  const failedReceipt = path.join(
    recoveryRoot,
    'receipts',
    `${crypto.randomUUID()}.json`,
  );
  await writeFile(
    failedReceipt,
    JSON.stringify({ ...receipt, recoveryId: path.basename(failedReceipt, '.json') }),
  );
  const orphanSources = path.join(recoveryRoot, 'sources', 'c'.repeat(40));
  await mkdir(orphanSources, { recursive: true });
  await writeFile(path.join(orphanSources, 'metadata.json'), '{}');
  const collected = await invoke({ ...f, sha }, 'gc');
  if (collected.code !== 0) throw new Error(collected.stderr);
  expect(collected.stdout).toContain(
    `retired the database maintenance record of removed release ${f.sha.slice(0, 12)}`,
  );
  for (const retired of [
    f.maintenance,
    path.join(recoveryRoot, `${f.sha}.json`),
    path.join(recoveryRoot, 'receipts', `${receipt.recoveryId}.json`),
    path.join(recoveryRoot, 'sources', f.sha),
    failedReceipt,
    orphanSources,
  ])
    expect(await pathExists(retired)).toBeFalse();
  sha = await release('revision after the retirement');
  const after = await invoke({ ...f, sha });
  if (after.code !== 0) throw new Error(after.stderr);
}

async function assertRecoveryFaultRefusals(
  f: FailedMaintenanceFixture,
  resetRuntime: () => Promise<void>,
): Promise<void> {
  const activeCases: readonly (readonly [string, string])[] = [
    ['recovery-backup', 'Retained backup differs'],
    ['recovery-schema', 'Actual schema differs'],
    ['recovery-drift', 'schema or backup changed'],
    ['recovery-inventory', 'applied migration inventory differs'],
    ['pending', 'all sealed migrations'],
    ['local', 'returned 503'],
    ['sha', 'release mismatch'],
    ['exit', 'exit failed'],
  ];
  for (const [fault, error] of activeCases) {
    try {
      await writeFile(f.configFile, JSON.stringify({ ...f.config, fault }));
      const recovery = await recover(f);
      expect(recovery.code, fault).toBe(1);
      expect(recovery.stderr, fault).toContain(error);
      const { receipt } = await recoveredReceipt(f);
      expect(receipt.status, fault).toBe('failed');
      expect((await result(f)).state.migrations, fault).toBe(1);
      expect((await result(f)).state.surface, fault).toBe('active');
      expect(await fileSha256(f.archive), fault).toBe(f.hashes.attempt);
      expect(await fileSha256(f.maintenance), fault).toBe(f.hashes.maintenance);
    } finally {
      await resetRuntime();
    }
  }

  /* Public verification runs after the surface reopened on the proven schema: it stays open. */
  const inactiveCases: readonly (readonly [string, string])[] = [
    ['public', 'returned 503'],
    ['public-identity', 'release mismatch'],
  ];
  for (const [fault, error] of inactiveCases) {
    try {
      await writeFile(f.configFile, JSON.stringify({ ...f.config, fault }));
      const recovery = await recover(f);
      expect(recovery.code, fault).toBe(1);
      expect(recovery.stderr, fault).toContain(error);
      const { receipt } = await recoveredReceipt(f);
      expect(receipt.status, fault).toBe('failed');
      expect((await result(f)).state.migrations, fault).toBe(1);
      expect((await result(f)).state.surface, fault).toBe('inactive');
      expect(await fileSha256(f.archive), fault).toBe(f.hashes.attempt);
      expect(await fileSha256(f.maintenance), fault).toBe(f.hashes.maintenance);
    } finally {
      await resetRuntime();
    }
  }

  /* Altered outputs, missing backup and foreign attempt are refused before success. */
  const backup = f.initial.maintenance.backup;
  if (!backup) throw new Error('Missing fixture backup');
  const backupBytes = await readFile(backup.id);
  const outputFile = path.join(f.runtimeRoot, 'releases', f.sha, 'build-output');
  const outputBytes = await readFile(outputFile);
  try {
    const foreign = await recover(f, crypto.randomUUID());
    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toContain('managed file not found');
    await unlink(backup.id);
    const missing = await recover(f);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('ENOENT');
    await writeFile(backup.id, backupBytes);
    await writeFile(outputFile, 'changed');
    const changed = await recover(f);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('output');
    expect((await result(f)).state.surface).toBe('active');
  } finally {
    await writeFile(backup.id, backupBytes);
    await writeFile(outputFile, outputBytes);
    await resetRuntime();
  }

  /* A public failure on the proven schema leaves the surface open without closing it again. */
  try {
    await writeFile(
      f.configFile,
      JSON.stringify({ ...f.config, fault: 'recovery-close' }),
    );
    const recovery = await recover(f);
    expect(recovery.code).toBe(1);
    const { receipt } = await recoveredReceipt(f);
    expect(receipt.status).toBe('failed');
    expect(receipt.failure).toContain('returned 503');
    expect(receipt.failure).not.toContain('maintenance reclose failed');
    expect((await result(f)).state.surface).toBe('inactive');
    expect((await result(f)).state.migrations).toBe(1);
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
    const verification = await invoke(f, 'verify');
    expect(verification.code).toBe(1);
    expect(verification.stderr).toContain('explicit recovery');
  } finally {
    await resetRuntime();
  }

  /* Corrupt rehearsal and valid rehearsal belonging to another failed candidate are refused. */
  const rehearsalFile = path.join(f.stateRoot, 'runtime/rehearsals', `${f.sha}.json`);
  const rehearsalBytes = await readFile(rehearsalFile, 'utf8');
  try {
    const sealed = RehearsalReceiptSchema.parse(JSON.parse(rehearsalBytes));
    await writeFile(
      rehearsalFile,
      JSON.stringify({ ...sealed, candidateDigest: '0'.repeat(64) }),
    );
    const corrupt = await recover(f);
    expect(corrupt.code).toBe(1);
    expect(corrupt.stderr).toContain('candidate receipt checksum differs');
    const { candidateDigest: _previous, ...content } = sealed;
    const foreign = { ...content, preparedAt: new Date(0).toISOString() };
    await writeFile(
      rehearsalFile,
      JSON.stringify({ ...foreign, candidateDigest: canonicalDigest(foreign) }),
    );
    const changed = await recover(f);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('another sealed candidate');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
    expect((await result(f)).state.migrations).toBe(1);
  } finally {
    await writeFile(rehearsalFile, rehearsalBytes);
    await resetRuntime();
  }

  /* Post-mutation recovery requires a dedicated verifier rather than replaying backup verification. */
  try {
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'no-recovery' }));
    const recovery = await recover(f);
    expect(recovery.code).toBe(1);
    expect(recovery.stderr).toContain('requires database.maintenance.verifyRecovery');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
    expect((await result(f)).state.migrations).toBe(1);
  } finally {
    await resetRuntime();
  }

  /* A foreign requested serving SHA is refused before changing processes or database. */
  try {
    const recovery = await invoke(f, 'recover-database-maintenance', [
      '--sha',
      'f'.repeat(40),
      '--attempt',
      f.initial.attempt.attemptId,
    ]);
    expect(recovery.code).toBe(1);
    expect(recovery.stderr).toContain('Fresh verification expected');
    expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
    expect((await result(f)).state.migrations).toBe(1);
  } finally {
    await resetRuntime();
  }
}

async function assertManualRequiredCannotBeBypassed(
  f: FailedMaintenanceFixture,
  resetRuntime: () => Promise<void>,
): Promise<void> {
  try {
    const verify = await invoke(f, 'verify');
    expect(verify.code).toBe(1);
    expect(verify.stderr).toContain('explicit recovery');
    expect(databaseMaintenanceHasMigrated(f.initial.maintenance)).toBeFalse();
    await writeFile(path.join(f.publisherRoot, 'next.txt'), 'next revision');
    await git(f.publisherRoot, 'add', 'next.txt');
    await git(f.publisherRoot, 'commit', '-m', 'next revision');
    const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
    await writeFile(f.configFile, JSON.stringify({ ...f.config, sha, fault: 'none' }));
    const next = await invoke({ ...f, sha });
    expect(next.code).toBe(1);
    expect(next.stderr).toContain('already active for another release');
    const nodeStateRoot = path.join(f.root, 'assigned-node');
    const project = boundReleaseProject({
      ...f.project,
      runtimeRoot: undefined,
      deployment: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = resolveReleaseObservationIdentity(project);
    if (!identity) throw new Error('Rootless recovery fixture identity missing');
    const root = await assignDeploymentRoot({
      stateRoot: nodeStateRoot,
      identity,
      declaredRoot: f.runtimeRoot,
    });
    if (root.status !== 'assigned') throw new Error('Recovery fixture root not assigned');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...f.options, project, sha, nodeStateRoot }),
      ),
    ).rejects.toThrow('already active for another release');
    expect((await result(f)).state.migrations).toBe(1);
  } finally {
    await resetRuntime();
  }
}

async function assertPendingPointerBlocksVerifyThenRecovers(
  f: FailedMaintenanceFixture,
  resetRuntime: () => Promise<void>,
): Promise<void> {
  try {
    const root = path.join(f.stateRoot, 'runtime/database-maintenance-recovery');
    await Bun.write(
      path.join(root, `${f.sha}.json`),
      JSON.stringify({
        recoveryId: crypto.randomUUID(),
        receiptDigest: null,
        updatedAt: new Date().toISOString(),
      }),
    );
    const verification = await invoke(f, 'verify');
    expect(verification.code).toBe(1);
    expect(verification.stderr).toContain('explicit recovery');
    const recovery = await recover(f);
    if (recovery.code !== 0) throw new Error(recovery.stderr);
    expect((await result(f)).state.migrations).toBe(1);
  } finally {
    await resetRuntime();
  }
}

async function assertRecoveryLifecycleAndGc(f: FailedMaintenanceFixture): Promise<void> {
  const recovery = await recover(f);
  if (recovery.code !== 0) throw new Error(recovery.stderr);
  const { receipt } = await recoveredReceipt(f);
  expect(receipt.status).toBe('verified');
  expect(receipt.source.attemptId).toBe(f.initial.attempt.attemptId);
  expect(receipt.maintenance?.recovery).toBe('verified-after-mutation');
  expect(receipt.verification?.probes).toMatchObject({
    local: 'passed',
    public: 'passed',
  });
  expect(
    DatabaseMaintenanceRecoveryValidationSchema.parse(receipt.database).schemaDigest,
  ).toBe(canonicalDigest({ schema: 'new' }));
  const validationPrefix = 'recovery-validation-start:';
  const validationStarted = (await result(f)).events
    .find((event) => event.startsWith(validationPrefix))
    ?.slice(validationPrefix.length);
  const interruptionStarted = receipt.maintenance?.interruptionStartedAt;
  if (!validationStarted || !interruptionStarted)
    throw new Error('Recovery interval missing');
  expect(Date.parse(interruptionStarted)).toBeLessThanOrEqual(
    Date.parse(validationStarted),
  );
  expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
  expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
  expect((await result(f)).state).toMatchObject({ migrations: 1, surface: 'inactive' });
  const fresh = await invoke(f, 'verify');
  if (fresh.code !== 0) throw new Error(fresh.stderr);
  expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
  expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
  await assertTamperedRecoveryInvalidatesVerify(f);
  await assertGcRetiresRepairedMaintenance(f);
}

describe('native post-mutation recovery', () => {
  test('refuses faults, bypasses and pending pointers, then recovers with fresh protected/public checks, refuses tampered evidence, admits revisions and retires proof on GC', async () => {
    const f = await failedFixture();
    const verificationFile = path.join(f.stateRoot, f.project.verificationReportFile);
    const attemptReportFile = path.join(f.stateRoot, f.project.attemptReportFile);
    const [initialConfig, initialState, initialEvents, initialAttemptReport] =
      await Promise.all([
        readFile(f.configFile, 'utf8'),
        readFile(f.config.stateFile, 'utf8'),
        readFile(f.config.eventsFile, 'utf8'),
        readFile(attemptReportFile, 'utf8'),
      ]);
    const initialVerification =
      // tolerates: failed initial release may not have written a verification report yet.
      await readFile(verificationFile, 'utf8').catch(() => null);
    const recoveryRoot = path.join(f.stateRoot, 'runtime/database-maintenance-recovery');
    const resetRuntime = async () => {
      await rm(recoveryRoot, { recursive: true, force: true });
      await Promise.all([
        writeFile(f.configFile, initialConfig),
        writeFile(f.config.stateFile, initialState),
        writeFile(f.config.eventsFile, initialEvents),
        writeFile(attemptReportFile, initialAttemptReport),
        initialVerification === null
          ? rm(verificationFile, { force: true })
          : writeFile(verificationFile, initialVerification),
      ]);
    };
    await assertRecoveryFaultRefusals(f, resetRuntime);
    await assertManualRequiredCannotBeBypassed(f, resetRuntime);
    await assertPendingPointerBlocksVerifyThenRecovers(f, resetRuntime);
    await assertRecoveryLifecycleAndGc(f);
  }, 240_000);

  test('parses strict native and operator inputs without accepting arbitrary options', () => {
    const args = ['--sha', 'a'.repeat(40), '--attempt', crypto.randomUUID()];
    expect(parseDatabaseMaintenanceRecoveryArguments(args, false).sha).toBe(
      'a'.repeat(40),
    );
    for (const invalid of [
      args.slice(0, 2),
      [...args, '--sha', 'b'.repeat(40)],
      [...args, '--shell', 'true'],
      [...args, '--node-state-root', '/tmp'],
    ])
      expect(() => parseDatabaseMaintenanceRecoveryArguments(invalid, false)).toThrow();
  });
});
