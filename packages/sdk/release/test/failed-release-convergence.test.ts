import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { verifyCurrentRelease } from '../src/engine/current-verification.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { readActiveRuntimeManifestSet } from '../src/runtime/manifest-registry.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

/**
 * One failed verification used to wedge the conveyor for good.
 *
 * The registry's compare-and-set compared against `current` — the last release
 * that was *activated* — while the registry itself names the last release that
 * was *published*. A verification failure moves the first and not the second,
 * so from then on every release activated production and then died refusing to
 * record it: `expected <the failed sha>, found <the last verified one>`. The
 * next run planned a no-op, because the live revision was the one it would have
 * deployed. Measured on a live host: a day and a half of a healthy process
 * serving a revision the receipts could not name.
 */
describe('a release after a failed one converges instead of self-conflicting', () => {
  test('the fix of a failed release is verified and recorded', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    /*
     * Manual recovery, so the failed activation stays where the reproduction
     * left it. Automatic rollback would restore `current` and hide the very
     * divergence under test — and on the host that found this, the rollback
     * failed for the same reason the release did.
     */
    const project = boundReleaseProject({
      ...fixture.project,
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const first = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await runRelease(first);
    const layout = createReleaseLayout(first);
    const published = async () =>
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha;
    expect(await published()).toBe(fixture.sha);

    const nextRelease = async (name: string): Promise<string> => {
      await Bun.write(`${fixture.publisherRoot}/${name}.txt`, `${name}\n`);
      for (const args of [
        ['add', `${name}.txt`],
        ['commit', '-m', `${name} release`],
        ['push', 'origin', 'main'],
      ]) {
        await runStageCommand({
          command: 'git',
          args,
          cwd: fixture.publisherRoot,
          pathPolicy: 'bounded-system',
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        });
      }
      return await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    };

    healthy = false;
    const failedSha = await nextRelease('broken');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: failedSha }),
      ),
    ).rejects.toThrow('fixture runtime is unhealthy');
    /* The two facts have diverged: activated is not published. */
    expect(await getActiveReleaseSha(layout)).toBe(failedSha);
    expect(await published()).toBe(fixture.sha);

    healthy = true;
    const fixedSha = await nextRelease('fixed');
    await runRelease(
      ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: fixedSha }),
    );

    expect(await getActiveReleaseSha(layout)).toBe(fixedSha);
    expect(await published()).toBe(fixedSha);
  }, 60_000);

  /**
   * The host that is already wedged has one bounded way out.
   *
   * A re-run with no new commits plans a no-op, so the conveyor alone cannot
   * reach a revision it would not deploy. The command whose entire job is to
   * prove what is running is therefore the one that records it — it activates
   * nothing and changes no byte, it writes down a verdict it has just reached.
   */
  test('verifying the running release records it as serving', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    const project = boundReleaseProject({
      ...fixture.project,
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const first = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await runRelease(first);
    const layout = createReleaseLayout(first);

    healthy = false;
    await Bun.write(`${fixture.publisherRoot}/wedge.txt`, 'wedge\n');
    for (const args of [
      ['add', 'wedge.txt'],
      ['commit', '-m', 'wedge release'],
      ['push', 'origin', 'main'],
    ]) {
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    const wedgedSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: wedgedSha }),
      ),
    ).rejects.toThrow('fixture runtime is unhealthy');

    /* The defect is fixed outside the conveyor; the revision is unchanged. */
    healthy = true;
    await verifyCurrentRelease(project, 'supervisor', first.plan);

    expect(
      (await readActiveRuntimeManifestSet(fixture.runtimeRoot)).manifests[0]?.releaseSha,
    ).toBe(wedgedSha);
    expect(await getActiveReleaseSha(layout)).toBe(wedgedSha);
  }, 60_000);

  /**
   * `manual-required` names a state, not an action.
   *
   * It reached a live host with no named step anywhere in the attempt, so the
   * next move had to be reconstructed from this package's source at the moment
   * production was activated and unverified.
   */
  test('a manual recovery says what the person has to do', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    const project = boundReleaseProject({
      ...fixture.project,
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'manual',
          withDatabaseChanges: 'manual',
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    /* A release to roll back to: without one the recovery is unavailable, not manual. */
    await runRelease(options);

    healthy = false;
    await Bun.write(`${fixture.publisherRoot}/manual.txt`, 'manual\n');
    for (const args of [
      ['add', 'manual.txt'],
      ['commit', '-m', 'manual release'],
      ['push', 'origin', 'main'],
    ]) {
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    const failedSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...options, command: 'auto', sha: failedSha }),
      ),
    ).rejects.toThrow('fixture runtime is unhealthy');

    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );

    expect(attempt.recovery).toBe('manual-required');
    expect(attempt.recoverySteps.length).toBeGreaterThan(0);
    /* Both ways out are named, because only a person can choose between them. */
    expect(attempt.recoverySteps.join(' ')).toContain('rollback');
    expect(attempt.recoverySteps.join(' ')).toContain('verify');
    /* The reason a program acts on, in the attempt and in the public result built from it. */
    expect(attempt.recoveryReasons).toEqual(['recovery-policy-manual']);
    const result = failedReleaseResult({
      command: 'deploy',
      sha: failedSha,
      transport: 'local',
      startedAt: new Date(),
      error: new ReleaseInvocationFailure(
        'ambiguous',
        new Error('fixture runtime is unhealthy'),
        {
          attempt,
          reportPaths: [],
        },
      ),
    });
    expect(result.recovery).toBe('manual-required');
    expect(result.recoveryReasons).toEqual(['recovery-policy-manual']);
  }, 60_000);
});
