import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  defineReleaseDeployConfig,
  readReleaseTerminalResult,
} from 'stitchdevkit/release';
import { ReleaseLifecycleReceiptSchema } from '../src/engine/outcome-schema.ts';
import {
  ReleaseTerminalResultRequestSchema,
  ReleaseTerminalResultSchema,
} from '../src/release/terminal-result.ts';
import { maintenanceNativeFixture } from './maintenance-native-fixture.ts';

const { fixture, invoke, result } = maintenanceNativeFixture();

describe('exact native terminal result read', () => {
  test('reads frozen maintenance evidence without replay or rewriting the original refusal', async () => {
    const f = await fixture();
    const invocationId = crypto.randomUUID();
    const run = await invoke(f, 'auto', undefined, invocationId);
    if (run.code !== 0) throw new Error(`${run.stderr}\n${run.stdout.slice(-6000)}`);
    const native = await result(f);
    const config = defineReleaseDeployConfig({
      project: f.project,
      projectRoot: f.publisherRoot,
      artifactRoot: path.join(f.root, 'artifacts'),
      runnerEntrypoint: path.join(f.publisherRoot, 'runner.ts'),
    });
    const request = ReleaseTerminalResultRequestSchema.parse({
      sha: f.sha,
      attemptId: native.attempt.attemptId,
      invocationId,
      mode: 'local',
    });
    const receiptFile = path.join(
      f.runtimeRoot,
      'state/runtime/receipts',
      `${f.sha}.json`,
    );
    const reportFile = path.join(f.runtimeRoot, 'state/runtime/verification.json');
    const attemptFile = path.join(
      f.runtimeRoot,
      'state/runtime/attempts',
      `${f.sha}-${request.attemptId}.json`,
    );
    const refusalFile = path.join(f.root, 'operator-failure.json');
    await writeFile(
      refusalFile,
      '{"status":"failed","failure":"verificationOperations[5].id","exitCode":1}\n',
    );
    const files = [
      receiptFile,
      reportFile,
      attemptFile,
      refusalFile,
      f.config.databaseFile,
      f.config.stateFile,
      f.config.eventsFile,
    ];
    const contents = () => Promise.all(files.map((file) => readFile(file, 'utf8')));
    const before = await contents();
    const frozen = await readReleaseTerminalResult({ config, request });
    if (frozen.association !== 'receipt-bound')
      throw new Error('Expected verified terminal result');
    expect(frozen.association).toBe('receipt-bound');
    expect(frozen.verification.operations.map((operation) => operation.id)).toEqual([
      'database',
      'output-integrity',
      'process-stability',
      'probes',
      'logs',
      'public-probes',
    ]);
    expect(frozen.attempt.database.migrationsApplied).toBeTrue();
    expect((await result(f)).state.migrations).toBe(1);
    expect(await contents()).toEqual(before);
    expect(new TextEncoder().encode(before[0]).byteLength).toBeLessThan(262_144);

    // An overwritten latest projection cannot change evidence frozen in the receipt.
    const projection = { ...frozen.verification, verifiedAt: '2099-01-01T00:00:00.000Z' };
    await writeFile(reportFile, JSON.stringify(projection));
    expect((await readReleaseTerminalResult({ config, request })).verification).toEqual(
      frozen.verification,
    );
    await writeFile(reportFile, before[1] ?? '');

    const { verificationReport: _frozen, ...unfrozen } = frozen.receipt;
    expect(ReleaseLifecycleReceiptSchema.safeParse(unfrozen).success).toBeFalse();
    await writeFile(receiptFile, JSON.stringify(unfrozen));
    const unfrozenBefore = await contents();
    await expect(readReleaseTerminalResult({ config, request })).rejects.toThrow();
    expect(await contents()).toEqual(unfrozenBefore);
    await writeFile(receiptFile, before[0] ?? '');

    const mismatches = [
      {
        file: receiptFile,
        value: { ...frozen.receipt, invocationId: crypto.randomUUID() },
        cause: 'identity-mismatch',
      },
      {
        file: receiptFile,
        value: { ...frozen.receipt, attemptId: crypto.randomUUID() },
        cause: 'identity-mismatch',
      },
      {
        file: attemptFile,
        value: { ...frozen.attempt, status: 'failed' },
        cause: 'incomplete-failed-attempt',
      },
      {
        file: attemptFile,
        value: { ...frozen.attempt, finishedAt: null },
        cause: 'incomplete-attempt',
      },
    ];
    for (const mismatch of mismatches) {
      const original = await readFile(mismatch.file, 'utf8');
      await writeFile(mismatch.file, JSON.stringify(mismatch.value));
      const unchanged = await contents();
      await expect(readReleaseTerminalResult({ config, request })).rejects.toThrow(
        mismatch.cause,
      );
      expect(await contents()).toEqual(unchanged);
      await writeFile(mismatch.file, original);
    }
    await expect(
      readReleaseTerminalResult({
        config,
        request: { ...request, attemptId: crypto.randomUUID() },
      }),
    ).rejects.toThrow('ENOENT');
    await expect(
      readReleaseTerminalResult({
        config,
        request: { ...request, invocationId: crypto.randomUUID() },
      }),
    ).rejects.toThrow('identity-mismatch');
    expect(await contents()).toEqual(before);
    expect((await result(f)).state.migrations).toBe(1);
    expect(await readFile(refusalFile, 'utf8')).toBe(before[3] ?? '');

    for (const invalid of [
      { ...frozen, association: 'failed-attempt' },
      { ...frozen, receipt: { ...frozen.receipt, verificationReport: projection } },
      { ...frozen, attempt: { ...frozen.attempt, candidateDigest: 'e'.repeat(64) } },
      { ...frozen, attempt: { ...frozen.attempt, startedAt: frozen.receipt.verifiedAt } },
    ])
      expect(ReleaseTerminalResultSchema.safeParse(invalid).success).toBeFalse();
  }, 120_000);
});
