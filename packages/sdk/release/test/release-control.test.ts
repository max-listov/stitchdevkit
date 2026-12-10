import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import {
  ActiveReleaseControlSchema,
  assertReleaseNotCancelled,
  clearActiveReleaseControl,
  clearManualRollbackControl,
  openManualRollbackControl,
  readReleaseControlStatus,
  requestReleaseCancellation,
  writeActiveReleaseControl,
} from '../src/engine/control.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('cooperative release control', () => {
  test('a rollback cancellation survives the retained runner handing back control', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const operator = {
      attemptId: randomUUID(),
      invocationId: randomUUID(),
      pid: process.pid,
      sha: fixture.sha,
      startedAt: new Date().toISOString(),
    };
    await openManualRollbackControl(layout, operator);
    try {
      const retained = await writeActiveReleaseControl(layout, {
        ...operator,
        attemptId: randomUUID(),
        invocationId: null,
        transportRunId: null,
        command: 'rollback',
        stage: 'verify',
      });
      expect(
        await requestReleaseCancellation({
          runtimeRoot: layout.runtimeRoot,
          sha: fixture.sha,
        }),
      ).toMatchObject({ attemptId: operator.attemptId });
      await expect(assertReleaseNotCancelled(layout, retained)).rejects.toThrow(
        'cancelled',
      );
      await clearActiveReleaseControl(layout, retained);
      await expect(
        assertReleaseNotCancelled(layout, { ...operator, stage: 'verify' }),
      ).rejects.toThrow('cancelled');
    } finally {
      await clearManualRollbackControl(layout, operator.attemptId);
    }
    await assertReleaseNotCancelled(layout, { ...operator, stage: 'verify' });
  });

  test('the cancellation intent belongs to the exact attempt and commit', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const control = ActiveReleaseControlSchema.parse({
      schemaVersion: 1,
      attemptId: randomUUID(),
      sha: fixture.sha,
      command: 'auto',
      stage: 'build',
      pid: process.pid,
      transportRunId: null,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const directory = path.join(layout.stateRoot, 'runtime', 'control', 'cancellations');
    const intent = path.join(directory, `${control.attemptId}.json`);
    const record = {
      schemaVersion: 1,
      attemptId: control.attemptId,
      sha: control.sha,
      requestedAt: control.startedAt,
    };
    await mkdir(directory, { recursive: true });
    await assertReleaseNotCancelled(layout, control);
    await writeFile(intent, JSON.stringify({ ...record, attemptId: randomUUID() }));
    await expect(assertReleaseNotCancelled(layout, control)).rejects.toThrow(
      'attempt ID mismatch',
    );
    await writeFile(intent, JSON.stringify(record));
    await expect(assertReleaseNotCancelled(layout, control)).rejects.toThrow(
      'was cancelled',
    );
  });

  test('names the in-flight attempt and cancels only at a stage boundary', async () => {
    const fixture = await createReleaseFixture();
    const installStarted = path.join(fixture.root, 'install-started');
    const project = boundReleaseProject({
      ...fixture.project,
      commands: {
        ...fixture.project.commands,
        install: {
          executable: 'bun',
          args: [
            '-e',
            `await Bun.write(${JSON.stringify(installStarted)}, 'started'); await Bun.sleep(250)`,
          ],
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'auto',
    });
    const layout = createReleaseLayout(options);
    const activePath = path.join(layout.stateRoot, 'runtime/control/active.json');
    const release = runRelease(options);
    const control = await untilRead(
      async () => {
        if (!(await Bun.file(activePath).exists())) return null;
        const parsed = ActiveReleaseControlSchema.parse(
          JSON.parse(await readFile(activePath, 'utf8')),
        );
        return parsed.stage === 'prepare' && (await Bun.file(installStarted).exists())
          ? parsed
          : null;
      },
      (found) => found !== null,
      5_000,
      'Release never entered the controlled prepare stage',
    );
    expect(control).toMatchObject({
      sha: fixture.sha,
      command: 'auto',
      stage: 'prepare',
      pid: process.pid,
    });
    await requestReleaseCancellation({
      runtimeRoot: releaseRuntimeRoot(project),
      sha: fixture.sha,
    });

    await expect(release).rejects.toThrow('was cancelled before stage preflight');
    expect(await Bun.file(activePath).exists()).toBeFalse();
    expect(await pathExists(layout.metadataPath)).toBeTrue();
    expect(await getActiveReleaseSha(layout)).toBeNull();
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt).toMatchObject({
      status: 'failed',
      failureKind: 'ReleaseCancellationError',
    });
  });

  test('refuses to cancel a different SHA', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      commands: {
        ...fixture.project.commands,
        install: { executable: 'bun', args: ['-e', 'await Bun.sleep(250)'] },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      command: 'prewarm',
    });
    const release = runRelease(options);
    const activePath = path.join(
      createReleaseLayout(options).stateRoot,
      'runtime/control/active.json',
    );
    await until(() => Bun.file(activePath).exists(), 5_000);
    await expect(
      requestReleaseCancellation({
        runtimeRoot: releaseRuntimeRoot(fixture.project),
        sha: 'f'.repeat(40),
      }),
    ).rejects.toThrow(`Active release is ${fixture.sha}`);
    await release;
  });

  test('distinguishes a working stage from a publisher that disappeared', async () => {
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
    });
    const layout = createReleaseLayout(options);
    const activePath = path.join(layout.stateRoot, 'runtime/control/active.json');
    await mkdir(path.dirname(activePath), { recursive: true });
    await writeFile(
      activePath,
      `${JSON.stringify({
        schemaVersion: 1,
        attemptId: randomUUID(),
        sha: fixture.sha,
        command: 'auto',
        stage: 'prepare',
        pid: 42,
        transportRunId: 'direct-fixture',
        invocationId: randomUUID(),
        startedAt: '2026-08-27T00:00:00.000Z',
        updatedAt: '2026-08-27T00:01:00.000Z',
      })}\n`,
    );
    const now = () => new Date('2026-08-27T00:07:00.000Z');

    expect(
      await readReleaseControlStatus(layout.runtimeRoot, {
        now,
        probeOwner: probeWhere(() => true),
      }),
    ).toMatchObject({
      status: 'running',
      silentForMs: 360_000,
      expectedSilenceMs: 1_200_000,
      lastProgressAt: '2026-08-27T00:01:00.000Z',
    });
    expect(
      await readReleaseControlStatus(layout.runtimeRoot, {
        now,
        probeOwner: probeWhere(() => false),
      }),
    ).toMatchObject({
      status: 'publisher-gone',
      silentForMs: 360_000,
      expectedSilenceMs: 1_200_000,
    });
    expect(await Bun.file(activePath).exists()).toBeTrue();
  });
});
