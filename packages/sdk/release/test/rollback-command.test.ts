import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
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
import { verifyServingRelease } from '../src/transports/verify.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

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

describe('operator rollback command', () => {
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

  test('refuses before the target runner starts when the target was sealed under another identity', async () => {
    const fixture = await createLoopbackDeployFixture();
    const secondSha = await releaseTwice(fixture);
    const seal = async (sha: string, projectId: string) => {
      const manifest = path.join(
        fixture.runtimeRoot,
        'releases',
        sha,
        '.release/runtime-manifest.json',
      );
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
    await seal(secondSha, 'current-product');
    await seal(fixture.sha, 'legacy-product');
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
  }, 120_000);

  test('refuses before running anything when the target kept no runner', async () => {
    const fixture = await createLoopbackDeployFixture();
    const secondSha = await releaseTwice(fixture);
    await rm(path.join(fixture.runtimeRoot, 'state/runtime/runners', fixture.sha), {
      recursive: true,
      force: true,
    });

    await expect(
      rollbackProject(fixture.config, fixture.sha, fixture.executables),
    ).rejects.toThrow(`rollback-target-runner-missing: ${fixture.sha}`);
    expect(
      requireProcessSync(
        ['readlink', '-f', path.join(fixture.runtimeRoot, 'current')],
        process.cwd(),
      ),
    ).toEndWith(secondSha);
  }, 120_000);

  test('deploy verify proves the serving release and records it, where a repeated deploy could not', async () => {
    const fixture = await createLoopbackDeployFixture();
    await releaseTwice(fixture);
    /*
     * What a run that activated and then failed its verification leaves behind:
     * `current` names a release nobody recorded as serving.
     */
    const current = path.join(fixture.runtimeRoot, 'current');
    await rm(current);
    await symlink(path.join('releases', fixture.sha), current);

    const verification = await verifyServingRelease({
      config: fixture.config,
      executables: fixture.executables,
    });
    expect(verification).toMatchObject({ status: 'verified', sha: fixture.sha });
    const attempt = JSON.parse(
      await readFile(
        path.join(fixture.runtimeRoot, 'state', fixture.config.project.attemptReportFile),
        'utf8',
      ),
    );
    expect(attempt).toMatchObject({
      command: 'verify',
      status: 'verified',
      sha: fixture.sha,
    });
  }, 120_000);

  test('deploy gc collects on the node with the operator engine and reports each cleanup', async () => {
    const fixture = await createLoopbackDeployFixture();
    const secondSha = await releaseTwice(fixture);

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
    expect(
      (await readdir('/tmp')).filter((name) =>
        name.startsWith(`stitchdevkit-release-control-${process.pid}-`),
      ),
    ).toEqual([]);
  }, 120_000);

  test('refuses a rollback to the already-active release', async () => {
    const fixture = await createLoopbackDeployFixture();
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

    await expect(
      rollbackProject(fixture.config, fixture.sha, {
        ssh: fixture.executables.ssh,
      }),
    ).rejects.toThrow('already active');
  });

  test('a rollback cut off after the switch is named by the repeat, and verify finishes it', async () => {
    const fixture = await createLoopbackDeployFixture();
    await releaseTwice(fixture);
    /*
     * What a dropped foreground connection leaves once the engine switched `current`:
     * the target serves, and the attempt that switched it is a rollback still running,
     * because the process that would have closed it died with the connection.
     */
    const current = path.join(fixture.runtimeRoot, 'current');
    await rm(current);
    await symlink(path.join('releases', fixture.sha), current);
    const attemptPath = path.join(
      fixture.runtimeRoot,
      'state',
      fixture.config.project.attemptReportFile,
    );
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
      await verifyServingRelease({
        config: fixture.config,
        executables: fixture.executables,
      }),
    ).toMatchObject({ status: 'verified', sha: fixture.sha });
    await expect(
      rollbackProject(fixture.config, fixture.sha, fixture.executables),
    ).rejects.toThrow(`Rollback target is already active: ${fixture.sha}`);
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
