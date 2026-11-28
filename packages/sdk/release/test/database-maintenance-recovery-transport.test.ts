import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readRecoveryAnswer,
  recoverServingDatabaseMaintenance,
} from '../src/transports/database-maintenance-recovery.ts';
import { maintenanceRecoveryTransport } from './fixtures/maintenance-recovery-transport.ts';
import { maintenanceVerificationEntrypoint } from './fixtures/maintenance-verification-config.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';

const { fixture, invoke, result } = maintenanceNativeFixture();

test('serving recovery transport reads its exact durable receipt and refuses stale evidence or a failed command', async () => {
  const f = await fixture('local');
  const failed = await invoke(f);
  if (failed.code !== 1) throw new Error('Fixture must reach a failed SQL generation');
  const original = await result(f);
  await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
  const { ssh, scp, faultFile, savedReceipt } = await maintenanceRecoveryTransport(f);
  const recover = () =>
    recoverServingDatabaseMaintenance({
      config: {
        project: f.project,
        projectRoot: f.publisherRoot,
        runnerEntrypoint: maintenanceVerificationEntrypoint(),
        artifactRoot: path.join(f.root, 'artifact'),
      },
      sha: f.sha,
      attemptId: original.attempt.attemptId,
      executables: { ssh, scp },
    });
  const answer = await recover();
  if (!('databaseMaintenanceRecovery' in answer))
    throw new Error('expected a post-mutation recovery receipt');
  const receipt = answer.databaseMaintenanceRecovery;
  expect(receipt.status).toBe('verified');
  expect(receipt.source.sha).toBe(f.sha);
  expect(receipt.source.attemptId).toBe(original.attempt.attemptId);
  const archive = path.join(
    f.runtimeRoot,
    'state/runtime/database-maintenance-recovery/receipts',
    `${receipt.recoveryId}.json`,
  );
  expect(JSON.parse(await readFile(archive, 'utf8'))).toEqual(receipt);
  await writeFile(savedReceipt, JSON.stringify(receipt));
  await writeFile(faultFile, 'stale');
  await expect(recover()).rejects.toThrow('foreign or unverified evidence');
  await writeFile(faultFile, 'exit');
  await expect(recover()).rejects.toThrow('Database maintenance recovery failed');
  expect((await result(f)).state.migrations).toBe(1);
}, 120_000);

test('a pre-mutation closure is judged by the predecessor it serves, with or without --serving-sha', () => {
  const failed = 'e'.repeat(40);
  const served = '4'.repeat(40);
  const attemptId = crypto.randomUUID();
  const said = (change: Record<string, unknown> = {}) =>
    JSON.stringify({
      databaseMaintenancePreMutationRecovery: {
        schema: 'database-maintenance-premutation-recovery/v1',
        sha: failed,
        attemptId,
        servingSha: served,
        pendingMigrations: ['20261021043851_platform'],
        status: 'would-recover',
        ...change,
      },
    });
  const judge = (stdout: string, servingSha?: string, dryRun = true) =>
    readRecoveryAnswer({
      args: { sha: failed, attemptId, ...(servingSha ? { servingSha } : {}) },
      run: { sha: served, stdout: `prepare output\n${stdout}\n` },
      dryRun,
    });
  /* The failed SHA is not served: the answer names the predecessor, and that is what is checked. */
  expect(judge(said()).preMutation?.databaseMaintenancePreMutationRecovery.status).toBe(
    'would-recover',
  );
  expect(judge(said(), served).preMutation).not.toBeNull();
  expect(
    judge(said({ status: 'recovered' }), undefined, false).preMutation,
  ).not.toBeNull();
  for (const [stdout, servingSha, dryRun] of [
    [said({ sha: 'f'.repeat(40) }), undefined, true],
    [said({ attemptId: crypto.randomUUID() }), undefined, true],
    [said({ servingSha: 'a'.repeat(40) }), undefined, true],
    [said(), 'b'.repeat(40), true],
    [said(), undefined, false],
  ] satisfies [string, string | undefined, boolean][])
    expect(() => judge(stdout, servingSha, dryRun)).toThrow(
      'foreign or unverified evidence',
    );
  /* Any other answer still has to come from the SHA it was asked about. */
  expect(() => judge(JSON.stringify({ databaseMaintenanceRecoveryPreview: {} }))).toThrow(
    'serving SHA changed before execution',
  );
});
