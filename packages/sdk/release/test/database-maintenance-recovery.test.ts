import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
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

describe('native post-mutation recovery', () => {
  test('recovers with fresh protected/public checks, preserves failure, never repeats SQL and admits the next revision', async () => {
    const f = await failedFixture();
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
    await writeFile(path.join(f.publisherRoot, 'next.txt'), 'next revision');
    await git(f.publisherRoot, 'add', 'next.txt');
    await git(f.publisherRoot, 'commit', '-m', 'next revision');
    const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
    await git(f.publisherRoot, 'push', 'origin', 'main');
    await git(f.repositoryRoot, 'fetch', f.publisherRoot, 'main:main');
    await writeFile(f.configFile, JSON.stringify({ ...f.config, sha, fault: 'none' }));
    const next = await invoke({ ...f, sha });
    if (next.code !== 0) throw new Error(next.stderr);
    const after = await result(f);
    expect(after.attempt.status).toBe('verified');
    expect(after.attempt.sha).toBe(sha);
    expect(after.state.migrations).toBe(1);
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
  }, 120_000);

  for (const [fault, error, closed] of [
    ['recovery-backup', 'Retained backup differs', 'active'],
    ['recovery-schema', 'Actual schema differs', 'active'],
    ['recovery-drift', 'schema or backup changed', 'active'],
    ['recovery-inventory', 'applied migration inventory differs', 'active'],
    ['pending', 'all sealed migrations', 'active'],
    ['local', 'returned 503', 'active'],
    ['sha', 'release mismatch', 'active'],
    ['exit', 'exit failed', 'active'],
    /* Public verification runs after the surface reopened on the proven schema: it stays open. */
    ['public', 'returned 503', 'inactive'],
    ['public-identity', 'release mismatch', 'inactive'],
  ]) {
    test(`refuses ${fault}, keeps the failure and leaves the surface ${closed}`, async () => {
      if (
        typeof fault !== 'string' ||
        typeof error !== 'string' ||
        (closed !== 'active' && closed !== 'inactive')
      )
        throw new Error('Invalid case');
      const f = await failedFixture();
      await writeFile(f.configFile, JSON.stringify({ ...f.config, fault }));
      const recovery = await recover(f);
      expect(recovery.code).toBe(1);
      expect(recovery.stderr).toContain(error);
      const { receipt } = await recoveredReceipt(f);
      expect(receipt.status).toBe('failed');
      expect((await result(f)).state.migrations).toBe(1);
      expect((await result(f)).state.surface).toBe(closed);
      expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
      expect(await fileSha256(f.maintenance)).toBe(f.hashes.maintenance);
    }, 120_000);
  }

  test('refuses altered outputs, missing backup and foreign attempt before success', async () => {
    const f = await failedFixture();
    const foreign = await recover(f, crypto.randomUUID());
    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toContain('managed file not found');
    const backup = f.initial.maintenance.backup;
    if (!backup) throw new Error('Missing fixture backup');
    const bytes = await readFile(backup.id);
    await unlink(backup.id);
    const missing = await recover(f);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('ENOENT');
    await writeFile(backup.id, bytes);
    await writeFile(
      path.join(f.runtimeRoot, 'releases', f.sha, 'build-output'),
      'changed',
    );
    const changed = await recover(f);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('output');
    expect((await result(f)).state.surface).toBe('active');
  }, 120_000);

  test('a public failure on the proven schema leaves the surface open without closing it again', async () => {
    const f = await failedFixture();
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
  }, 120_000);

  test('ordinary verify and next revision cannot bypass a manual-required generation', async () => {
    const f = await failedFixture();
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
  }, 120_000);

  test('refuses a corrupt rehearsal and a valid rehearsal belonging to another failed candidate', async () => {
    const f = await failedFixture();
    const file = path.join(f.stateRoot, 'runtime/rehearsals', `${f.sha}.json`);
    const sealed = RehearsalReceiptSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    await writeFile(file, JSON.stringify({ ...sealed, candidateDigest: '0'.repeat(64) }));
    const corrupt = await recover(f);
    expect(corrupt.code).toBe(1);
    expect(corrupt.stderr).toContain('candidate receipt checksum differs');
    const { candidateDigest: _previous, ...content } = sealed;
    const foreign = { ...content, preparedAt: new Date(0).toISOString() };
    await writeFile(
      file,
      JSON.stringify({ ...foreign, candidateDigest: canonicalDigest(foreign) }),
    );
    const changed = await recover(f);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toContain('another sealed candidate');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
    expect((await result(f)).state.migrations).toBe(1);
  }, 120_000);

  test('a tampered recovery receipt cannot unlock verification', async () => {
    const f = await failedFixture();
    const recovered = await recover(f);
    if (recovered.code !== 0) throw new Error(recovered.stderr);
    const { file, receipt } = await recoveredReceipt(f);
    await writeFile(file, JSON.stringify({ ...receipt, digest: '0'.repeat(64) }));
    const verify = await invoke(f, 'verify');
    expect(verify.code).toBe(1);
    expect(verify.stderr).toContain('digest changed');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
  }, 120_000);

  test('GC retires a repaired build with its ended maintenance only when its kept metadata still proves the end', async () => {
    const f = await failedFixture();
    const recovered = await recover(f);
    if (recovered.code !== 0) throw new Error(recovered.stderr);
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

    let sha = f.sha;
    for (let index = 0; index < 3; index += 1) {
      sha = await release(`next revision ${index}`);
      const next = await invoke({ ...f, sha });
      if (next.code !== 0) throw new Error(next.stderr);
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
  }, 180_000);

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

  test('requires a dedicated post-mutation verifier instead of replaying pre-mutation backup verification', async () => {
    const f = await failedFixture();
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'no-recovery' }));
    const recovery = await recover(f);
    expect(recovery.code).toBe(1);
    expect(recovery.stderr).toContain('requires database.maintenance.verifyRecovery');
    expect(await fileSha256(f.archive)).toBe(f.hashes.attempt);
    expect((await result(f)).state.migrations).toBe(1);
  }, 120_000);

  test('a crash leaving a pending pointer cannot admit ordinary verification', async () => {
    const f = await failedFixture();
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
  }, 120_000);

  test('changed original failure invalidates an otherwise healthy recovery receipt', async () => {
    const f = await failedFixture();
    const recovery = await recover(f);
    if (recovery.code !== 0) throw new Error(recovery.stderr);
    await writeFile(f.archive, `${await readFile(f.archive, 'utf8')}\n`);
    const verification = await invoke(f, 'verify');
    expect(verification.code).toBe(1);
    expect(verification.stderr).toContain('source evidence changed');
  }, 120_000);

  test('refuses a foreign requested serving SHA before changing processes or database', async () => {
    const f = await failedFixture();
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
  }, 120_000);
});
