import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  requireProcess,
  requireProcessSync,
} from '../../../../test/fixtures/run-process.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { rollbackProject } from '../src/transports/rollback.ts';
import { parseDeployRequest } from '../src/transports/schemas.ts';
import { collectServingGarbage } from '../src/transports/serving-gc.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import { executeVerifyServingRelease } from '../src/transports/verify.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';
import { retainAnOlderRunner } from './fixtures/older-retained-runner.ts';

/** SHA A released, then SHA B released over it; returns B. */
async function releaseTwice(
  fixture: Awaited<ReturnType<typeof createLoopbackDeployFixture>>,
): Promise<string> {
  /* First release: SHA A becomes active and leaves its persistent runner. */
  await executeDeployTransport({
    config: fixture.config,
    sha: fixture.sha,
    activeSha: null,
    plan: loopbackReleasePlan,
    mode: 'direct',
    startedAt: new Date(),
    orchestration: [],
    executables: fixture.executables,
  });

  /* Second release: SHA B supersedes it. */
  await writeFile(path.join(fixture.projectRoot, 'note.txt'), 'second release\n');
  const git = (...args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: fixture.projectRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  await git('add', 'note.txt');
  await git('commit', '-m', 'second release');
  await git('push', 'origin', 'main');
  const secondSha = await requireProcess(
    ['git', 'rev-parse', 'HEAD'],
    fixture.projectRoot,
  );
  await executeDeployTransport({
    config: fixture.config,
    sha: secondSha,
    activeSha: fixture.sha,
    plan: loopbackReleasePlan,
    mode: 'direct',
    startedAt: new Date(),
    orchestration: [],
    executables: fixture.executables,
  });
  return secondSha;
}

type LoopbackFixture = Awaited<ReturnType<typeof createLoopbackDeployFixture>>;

interface SavedFile {
  bytes: Buffer;
  mode: number;
}

async function readSavedFile(file: string): Promise<SavedFile | null> {
  try {
    const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
    return { bytes, mode: info.mode & 0o777 };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function restoreSavedFile(file: string, saved: SavedFile | null): Promise<void> {
  if (saved === null) {
    await rm(file, { force: true });
    return;
  }
  await chmod(file, 0o644).catch(() => undefined);
  await writeFile(file, saved.bytes);
  await chmod(file, saved.mode);
}

async function assertIdentityMismatchRefused(
  fixture: LoopbackFixture,
  secondSha: string,
): Promise<void> {
  const manifestOf = (sha: string) =>
    path.join(fixture.runtimeRoot, 'releases', sha, '.release/runtime-manifest.json');
  const secondManifest = manifestOf(secondSha);
  const firstManifest = manifestOf(fixture.sha);
  const [savedSecond, savedFirst] = await Promise.all([
    readSavedFile(secondManifest),
    readSavedFile(firstManifest),
  ]);
  const seal = async (manifest: string, projectId: string) => {
    await mkdir(path.dirname(manifest), { recursive: true });
    await chmod(manifest, 0o644).catch(() => undefined);
    await writeFile(
      manifest,
      JSON.stringify({
        identity: {
          schemaVersion: 1,
          projectId,
          deploymentId: 'primary',
          environment: 'production',
        },
      }),
    );
  };
  try {
    await seal(secondManifest, 'current-product');
    await seal(firstManifest, 'legacy-product');
    /* The target's runner never starts: it would have written an attempt of its own. */
    const attemptReport = path.join(
      fixture.runtimeRoot,
      'state',
      fixture.config.project.attemptReportFile,
    );
    const attemptBefore = await readFile(attemptReport, 'utf8');

    await expect(
      rollbackProject(fixture.config, fixture.sha, fixture.executables),
    ).rejects.toThrow(
      `rollback-target-identity-differs: ${fixture.sha} was released as legacy-product/primary/production, and this deployment is current-product/primary/production`,
    );
    expect(
      requireProcessSync(
        ['readlink', '-f', path.join(fixture.runtimeRoot, 'current')],
        process.cwd(),
      ),
    ).toEndWith(secondSha);
    expect(await readFile(attemptReport, 'utf8')).toBe(attemptBefore);
  } finally {
    await restoreSavedFile(secondManifest, savedSecond);
    await restoreSavedFile(firstManifest, savedFirst);
  }
}

async function assertMissingRunnerRefused(
  fixture: LoopbackFixture,
  secondSha: string,
): Promise<void> {
  const runnerDir = path.join(fixture.runtimeRoot, 'state/runtime/runners', fixture.sha);
  const stashed = path.join(fixture.root, 'stashed-runner');
  await rename(runnerDir, stashed);
  try {
    await expect(
      rollbackProject(fixture.config, fixture.sha, fixture.executables),
    ).rejects.toThrow(`rollback-target-runner-missing: ${fixture.sha}`);
    expect(
      requireProcessSync(
        ['readlink', '-f', path.join(fixture.runtimeRoot, 'current')],
        process.cwd(),
      ),
    ).toEndWith(secondSha);
  } finally {
    await rename(stashed, runnerDir);
  }
}

describe('operator rollback command', () => {
  /*
   * One file-scoped host deployed twice (SHA A -> SHA B) backs the refusal, serving-GC,
   * deploy-verify and older-runner cases in sequence; each case restores the state it mutates
   * before the final rollback to SHA A runs.
   */
  let sharedHost: Promise<{ fixture: LoopbackFixture; secondSha: string }> | undefined;
  const releasedTwiceHost = () =>
    (sharedHost ??= (async () => {
      const fixture = await createLoopbackDeployFixture({ lifetime: 'file' });
      const secondSha = await releaseTwice(fixture);
      return { fixture, secondSha };
    })());

  test('re-activates a retained release from its persisted runner, without a rebuild', async () => {
    const fixture = await createLoopbackDeployFixture({ measuredAvailability: true });
    await releaseTwice(fixture);

    /* Roll back to SHA A: no artifact, no build — the persisted runner. */
    const result = await rollbackProject(
      fixture.config,
      fixture.sha,
      fixture.executables,
    );

    expect(result.command).toBe('rollback');
    expect(result.status).toBe('succeeded');
    expect(result.serviceAvailability).toMatchObject({
      status: 'measured',
      interruptionMs: 0,
    });
    expect(result.sha).toBe(fixture.sha);
    expect(result.stages.map((stage) => stage.id)).toEqual([
      'activate',
      'verify',
      'cleanup',
    ]);
    const current = path.join(fixture.runtimeRoot, 'current');
    expect(requireProcessSync(['readlink', '-f', current], process.cwd())).toContain(
      fixture.sha,
    );
    /*
     * Two real loopback deploys and a rollback over a spawned transport. The
     * bound is a hang detector, not a speed measurement: at 15s it measured the
     * machine's load instead, reddening a full suite at 15038ms while proving
     * nothing about the rollback it exists to check.
     */
  }, 120_000);

  test('refuses identity mismatch, missing runner and already-active rollback, then collects serving garbage', async () => {
    /*
     * Staged runners are named by this process, and another file in the same worker may keep one on
     * purpose (a rollback whose node outcome is unknown): only what this test's calls staged counts.
     */
    const stagedHere = async () =>
      (await readdir('/tmp')).filter((name) =>
        name.startsWith(`stitchdevkit-release-control-${process.pid}-`),
      );
    const stagedBefore = new Set(await stagedHere());
    const { fixture, secondSha } = await releasedTwiceHost();

    await assertIdentityMismatchRefused(fixture, secondSha);
    await assertMissingRunnerRefused(fixture, secondSha);

    await expect(
      rollbackProject(fixture.config, secondSha, {
        ssh: fixture.executables.ssh,
      }),
    ).rejects.toThrow('already active');

    const collection = await collectServingGarbage({
      config: fixture.config,
      executables: fixture.executables,
    });

    expect(collection).toMatchObject({
      schema: 'release-serving-gc/v1',
      status: 'collected',
      sha: secondSha,
      failureDetail: null,
    });
    expect(collection.cleanups.length).toBeGreaterThan(0);
    /* The shipped runner is removed with its directory; nothing is left in /tmp. */
    expect((await stagedHere()).filter((name) => !stagedBefore.has(name))).toEqual([]);
  }, 180_000);

  test('deploy verify proves an unrecorded serving release and finishes an interrupted rollback', async () => {
    const { fixture } = await releasedTwiceHost();
    const current = path.join(fixture.runtimeRoot, 'current');
    const currentTarget = await readlink(current);
    const attemptPath = path.join(
      fixture.runtimeRoot,
      'state',
      fixture.config.project.attemptReportFile,
    );
    const verificationPath = path.join(
      fixture.runtimeRoot,
      'state',
      fixture.config.project.verificationReportFile,
    );
    const savedAttempt = await readSavedFile(attemptPath);
    const savedVerification = await readSavedFile(verificationPath);

    /*
     * What a run that activated and then failed its verification leaves behind:
     * `current` names a release nobody recorded as serving.
     */
    try {
      await rm(current);
      await symlink(path.join('releases', fixture.sha), current);

      const { verification } = await executeVerifyServingRelease({
        config: fixture.config,
        executables: fixture.executables,
      });
      expect(verification).toMatchObject({ status: 'verified', sha: fixture.sha });
      const attempt = JSON.parse(await readFile(attemptPath, 'utf8'));
      expect(attempt).toMatchObject({
        command: 'verify',
        status: 'verified',
        sha: fixture.sha,
      });
    } finally {
      await rm(current, { force: true });
      await symlink(currentTarget, current);
      await restoreSavedFile(attemptPath, savedAttempt);
      await restoreSavedFile(verificationPath, savedVerification);
    }

    /*
     * What a dropped foreground connection leaves once the engine switched `current`:
     * the target serves, and the attempt that switched it is a rollback still running,
     * because the process that would have closed it died with the connection.
     */
    try {
      await rm(current);
      await symlink(path.join('releases', fixture.sha), current);
      const attempt = JSON.parse(await readFile(attemptPath, 'utf8'));
      await writeFile(
        attemptPath,
        JSON.stringify({
          ...attempt,
          command: 'rollback',
          sha: fixture.sha,
          status: 'running',
          finishedAt: null,
        }),
      );

      await expect(
        rollbackProject(fixture.config, fixture.sha, fixture.executables),
      ).rejects.toThrow(
        new RegExp(
          `rollback-unfinished: ${fixture.sha} serves, but the rollback that made it current \\(attempt ${attempt.attemptId}\\) is running.*deploy verify`,
        ),
      );

      /* The named command finishes it, and the same repeat is then a plain refusal. */
      expect(
        (
          await executeVerifyServingRelease({
            config: fixture.config,
            executables: fixture.executables,
          })
        ).verification,
      ).toMatchObject({ status: 'verified', sha: fixture.sha });
      await expect(
        rollbackProject(fixture.config, fixture.sha, fixture.executables),
      ).rejects.toThrow(`Rollback target is already active: ${fixture.sha}`);
    } finally {
      await rm(current, { force: true });
      await symlink(currentTarget, current);
      await restoreSavedFile(attemptPath, savedAttempt);
      await restoreSavedFile(verificationPath, savedVerification);
    }
  }, 180_000);

  test('a release whose runner an older DevKit built is rolled back by the runner of this invocation', async () => {
    const { fixture } = await releasedTwiceHost();
    const olderRunnerStarted = await retainAnOlderRunner(
      fixture.runtimeRoot,
      fixture.sha,
    );

    const result = await rollbackProject(
      fixture.config,
      fixture.sha,
      fixture.executables,
    );

    expect(result.status).toBe('succeeded');
    expect(result.sha).toBe(fixture.sha);
    expect(
      requireProcessSync(
        ['readlink', '-f', path.join(fixture.runtimeRoot, 'current')],
        process.cwd(),
      ),
    ).toContain(fixture.sha);
    /* The runner frozen at the target's release is not asked to read what a later DevKit wrote. */
    expect(await Bun.file(olderRunnerStarted).exists()).toBeFalse();
  }, 120_000);

  test('the deploy surface accepts --rollback and refuses plan intent beside it', () => {
    expect(parseDeployRequest(['--rollback', 'a'.repeat(40)])).toMatchObject({
      rollbackSha: 'a'.repeat(40),
      mode: 'direct',
    });
    expect(() =>
      parseDeployRequest(['--rollback', 'a'.repeat(40), '--force-full']),
    ).toThrow('plan intent does not apply');
  });
});
