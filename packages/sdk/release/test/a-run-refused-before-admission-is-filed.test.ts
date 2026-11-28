import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { LauncherEvidenceSchema } from '../src/artifact/launcher-evidence.ts';
import {
  acceptLauncher,
  observeLauncher,
  runGuardedLauncher,
} from '../src/artifact/launcher-guardian.ts';
import { recordPreAdmissionFailure } from '../src/artifact/launcher-pre-admission.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { LauncherObservationError } from '../src/transports/launcher-observation.ts';
import { writeLauncherArtifact } from './fixtures/launcher-artifact.ts';

const sha = 'a'.repeat(40);
const observation = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'fixture-app',
  deploymentId: 'primary',
  environment: 'production',
});
const tempRoot = temporaryRoots();

/** A runner that dies while loading, as a broken profile makes it: words the engine did not write. */
const DIES_LOADING =
  'throw new Error("fixture-secret-profile-value at /srv/private/profile.json");';

/** A node that accepted a run whose runner dies before the engine admits it. */
async function refusedRun(context: unknown, runner = DIES_LOADING) {
  // The launcher's approved absolute scratch boundary, as in the launcher tests.
  const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
  const runtime = await tempRoot('refused-run-runtime-');
  const stateRoot = await tempRoot('refused-run-observation-');
  const id = randomUUID();
  await writeLauncherArtifact(artifact, runtime, sha, runner, context);
  const root = await acceptLauncher(artifact, id, sha);
  const code = await runGuardedLauncher(
    root,
    id,
    sha,
    [
      '/bin/bash',
      path.join(artifact, 'release-launcher.sh'),
      '--detached',
      '--sha',
      sha,
      '--invocation-id',
      id,
      '--plan-file',
      path.join(artifact, 'release-plan.json'),
      '--source-bundle',
      path.join(artifact, 'source.bundle'),
    ],
    { observationStateRoot: stateRoot },
  );
  const attempts = path.join(runtime, 'state/runtime/attempts');
  const files: string[] = await readdir(attempts).catch(() => []);
  return { id, root, runtime, stateRoot, code, attempts, files };
}

describe('a run refused before the engine admitted it', () => {
  test('registration failure retains local failure evidence', async () => {
    const runtime = await tempRoot('refused-run-discovery-');
    const invocationId = randomUUID();
    const stateRoot = path.join(runtime, 'not-a-directory');
    await writeFile(stateRoot, 'blocked');
    const launcher = LauncherEvidenceSchema.parse({
      schema: 'release-launcher-evidence/v1',
      invocationId,
      sha,
      state: 'terminal',
      acceptedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pid: null,
      processIdentity: null,
      exitCode: 1,
      phase: 'engine',
      diagnosticRef: `lla1_${invocationId}`,
      stderrBytes: 0,
      stderrComplete: true,
      stderrSha256: null,
    });
    await expect(
      recordPreAdmissionFailure({
        runtimeRoot: runtime,
        launcher,
        observation,
        observationStateRoot: stateRoot,
        launcherRoot: path.join(runtime, 'state/runtime/launchers', invocationId),
      }),
    ).rejects.toThrow();
    const journal = await readObservationJournal({ runtimeRoot: runtime });
    if (journal.status !== 'ok') throw new Error('local evidence unavailable');
    expect(journal.records).toHaveLength(1);
    expect(journal.records[0]?.payload.state).toBe('failed');
  });

  test('is filed as a failed attempt and an event, and the caller still hears the launcher', async () => {
    const run = await refusedRun(observation);
    expect(run.code).toBe(1);
    expect(run.files).toHaveLength(1);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(path.join(run.attempts, run.files[0] ?? ''), 'utf8')),
    );
    expect(attempt).toMatchObject({
      invocationId: run.id,
      sha,
      status: 'failed',
      stage: 'sync',
      failureKind: 'launcher-lock-file',
      observation,
    });
    /* The node keeps where the reason is; the attempt does not copy it. */
    expect(attempt.failureDetail).toContain(`lla1_${run.id}`);
    expect(attempt.failureDetail).toContain('stderr-tail.log');
    expect(attempt.failureDetail).not.toContain('fixture-secret-profile-value');
    expect(await readFile(path.join(run.root, 'stderr-tail.log'), 'utf8')).toContain(
      'fixture-secret-profile-value',
    );
    /* An error the engine wrote no code for is no refusal: its words stay in the tail. */
    expect(attempt.failureDetail).not.toContain('reason');

    /* No pointer: the caller's verdict stays the launcher's, named at its phase. */
    expect(
      await Bun.file(
        path.join(run.runtime, 'state/runtime/invocations', `${run.id}.json`),
      ).exists(),
    ).toBe(false);
    const seen = await observeLauncher(run.root, run.id, sha);
    expect(seen.engine).toBeNull();
    expect(seen.launcher).toMatchObject({
      state: 'terminal',
      phase: 'lock-file',
      exitCode: 1,
    });

    const journal = await readObservationJournal({ runtimeRoot: run.runtime });
    if (journal.status !== 'ok') throw new Error(`journal ${journal.status}`);
    const events = journal.records;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      invocationId: run.id,
      observation,
      payload: { state: 'failed', productionStage: 'sync' },
    });
    expect(JSON.stringify(events)).not.toMatch(/fixture-secret|\/srv\/private/);

    const index = await readFile(path.join(run.stateRoot, 'index.json'), 'utf8');
    expect(index).toContain(run.runtime);
  });

  /*
   * A refusal the engine writes before it admits a run — a journal the node read further than it
   * reaches, a runtime root nobody issued — used to reach the operator as `launcher-failed at stage
   * not admitted; no command ran`, its words only in the stderr tail on the node. The runner leaves
   * the coded refusal for the guardian, and the operator, the attempt and the observation all name it.
   */
  test('a coded refusal before admission reaches the operator and the attempt', async () => {
    const engine = JSON.stringify(
      path.resolve(import.meta.dir, '../src/runner/runner.ts'),
    );
    const run = await refusedRun(
      observation,
      `import { runReleaseEngineCli } from ${engine};\nawait runReleaseEngineCli({}, '/', ['lock-file']);`,
    );
    expect(run.code).toBe(1);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(path.join(run.attempts, run.files[0] ?? ''), 'utf8')),
    );
    expect(attempt.failureKind).toBe('release-runtime-root-unresolved');
    expect(attempt.failureDetail).toStartWith(
      'release-runtime-root-unresolved: this project declares no runtimeRoot',
    );
    expect(attempt.failureDetail).toContain(`lla1_${run.id}`);

    const seen = await observeLauncher(run.root, run.id, sha);
    expect(seen.engine).toBeNull();
    expect(seen.launcher.refusal).toMatchObject({
      code: 'release-runtime-root-unresolved',
    });
    const said = new LauncherObservationError('launcher-failed', seen).message;
    expect(said).toContain(
      'engine=not-admitted; reason: release-runtime-root-unresolved: this project declares no runtimeRoot',
    );
    expect(said).not.toMatch(/^\s+at /m);

    /* The lifecycle event that leaves the node still carries only the state and the stage. */
    const journal = await readObservationJournal({ runtimeRoot: run.runtime });
    if (journal.status !== 'ok') throw new Error(`journal ${journal.status}`);
    expect(JSON.stringify(journal.records)).not.toContain('runtimeRoot');
  });

  test('a project nobody observes keeps the attempt and emits nothing', async () => {
    const run = await refusedRun(null);
    expect(run.files).toHaveLength(1);
    const journal = await readObservationJournal({ runtimeRoot: run.runtime });
    expect(journal.status === 'ok' ? journal.records : ['unreadable']).toEqual([]);
    expect(await Bun.file(path.join(run.stateRoot, 'index.json')).exists()).toBe(false);
  });

  test('an admitted run and a successful launch are never filed twice', async () => {
    const runtime = await tempRoot('refused-run-admitted-');
    const invocationId = randomUUID();
    const launcher = LauncherEvidenceSchema.parse({
      schema: 'release-launcher-evidence/v1',
      invocationId,
      sha,
      state: 'terminal',
      acceptedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pid: null,
      processIdentity: null,
      exitCode: 1,
      phase: 'engine',
      diagnosticRef: `lla1_${invocationId}`,
      stderrBytes: 0,
      stderrComplete: true,
      stderrSha256: null,
    });
    const input = {
      runtimeRoot: runtime,
      launcher,
      observation,
      observationStateRoot: null,
      launcherRoot: path.join(runtime, 'state/runtime/launchers', invocationId),
    };
    expect(
      await recordPreAdmissionFailure({
        ...input,
        launcher: { ...launcher, exitCode: 0 },
      }),
    ).toBe('succeeded');
    const invocations = path.join(runtime, 'state/runtime/invocations');
    await mkdir(invocations, { recursive: true });
    await writeFile(path.join(invocations, `${invocationId}.json`), '{}');
    expect(await recordPreAdmissionFailure(input)).toBe('admitted');
    await rm(invocations, { recursive: true });
    /* The engine writes its pointer fail-open; the archive alone still says it was admitted. */
    const recorded = await recordPreAdmissionFailure(input);
    expect(recorded).toBe('recorded');
    expect(await recordPreAdmissionFailure(input)).toBe('admitted');
    expect(await readdir(path.join(runtime, 'state/runtime/attempts'))).toHaveLength(1);
  });
});
