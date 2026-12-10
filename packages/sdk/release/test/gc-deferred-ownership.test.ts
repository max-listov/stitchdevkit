import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc, scheduleReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { PREPARE_CACHE_VERDICT_FILE } from '../src/engine/prepare-cache-verdict.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { readReleaseGcStatus } from './fixtures/release-gc-status.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** A release root nothing serves, which reclamation exists to remove. */
async function abandonedRelease(fixture: {
  options: Parameters<typeof createReleaseLayout>[0];
  repositoryRoot: string;
  sha: string;
}): Promise<string> {
  const layout = createReleaseLayout(fixture.options);
  const staleSha = '4'.repeat(40);
  const candidate = path.join(layout.releasesRoot, staleSha);
  await mkdir(layout.releasesRoot, { recursive: true });
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'add', '--detach', candidate, fixture.sha],
    cwd: fixture.repositoryRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return candidate;
}

describe('maintenance that could not judge what is ours', () => {
  /*
   * The regression, in the place it was introduced. 0.55.0 began writing a
   * verdict beside the prepare cache entries, and that root is inventoried
   * against the shape of a cache key — 64 hex characters. A name the walk does
   * not recognise makes the artifact `ambiguous`, one ambiguous artifact makes
   * the whole plan `ambiguous-owner`, and an ambiguous plan skips selection
   * altogether. So every node with a prepare cache stopped reclaiming anything
   * the day it upgraded, and the plan still reported itself as a plan.
   */
  test('does not mistake its own bookkeeping for a stranger', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock'],
        minimumColdPreparationDurationMs: 0,
      },
    });
    const options = { ...fixture.options, project };
    const layout = createReleaseLayout(options);
    const candidate = await abandonedRelease({ ...fixture, options });
    const cacheRoot = path.join(layout.stateRoot, 'prepare-cache');
    await mkdir(cacheRoot, { recursive: true });
    await writeFile(path.join(cacheRoot, PREPARE_CACHE_VERDICT_FILE), '{}');

    await scheduleReleaseGc(options);
    await runPendingReleaseGc(options);

    const status = await readReleaseGcStatus(options);
    expect(status.latest[0]).toMatchObject({ status: 'completed', outcome: 'completed' });
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);

  /*
   * And the defect the regression exposed. `ambiguous-owner` stops the planner
   * before selection, so nothing is decided and nothing is carried out — but
   * the run finished without error, and finishing without error was written
   * down as `completed`, the terminal success state. The intent was never
   * selected again, while the condition it waited on is resolvable from
   * outside. Measured on a production node: a root eligible, unpinned, past the
   * declared generation count, retained anyway, with nothing left to replan
   * until the next release.
   */
  test('waits for the ownership it could not read instead of claiming it finished', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const candidate = await abandonedRelease(fixture);
    /* A name the walk cannot judge, which is what `ambiguous` is for. */
    const stranger = path.join(layout.releasesRoot, 'left-here-by-somebody-else');
    await mkdir(stranger, { recursive: true });

    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);

    const deferred = await readReleaseGcStatus(fixture.options);
    expect(deferred.counts.deferred).toBe(1);
    expect(deferred.counts.completed).toBe(0);
    expect(deferred.latest[0]).toMatchObject({
      status: 'deferred',
      outcome: 'ambiguous-owner',
    });
    /* Nothing was decided, so nothing was removed. */
    expect(await pathExists(candidate)).toBeTrue();

    /*
     * The condition is resolved out of band, exactly as an operator resolves
     * it — and the same intent is replanned without waiting for a release.
     */
    await rm(stranger, { recursive: true });
    await runPendingReleaseGc(fixture.options);

    const finished = await readReleaseGcStatus(fixture.options);
    expect(finished.counts.deferred).toBe(0);
    expect(finished.latest[0]).toMatchObject({
      status: 'completed',
      outcome: 'completed',
    });
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);

  /*
   * Reclamation used to be reachable only through a release, so a node that had
   * spent its intent had to publish something to get its disk back — and what
   * it needed back was the headroom its next release would refuse to start
   * without. Measured on a production node: an eligible, unpinned 4.6 GB root
   * unreachable, 260 MB above its own start threshold.
   */
  test('can be asked for without publishing anything', async () => {
    const fixture = await createReleaseFixture();
    const candidate = await abandonedRelease(fixture);

    /* No intent exists at all: nothing has been released since it was spent. */
    await runPendingReleaseGc(fixture.options);
    expect(await pathExists(candidate)).toBeTrue();

    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);
    expect(await pathExists(candidate)).toBeFalse();
    expect((await readReleaseGcStatus(fixture.options)).latest[0]).toMatchObject({
      status: 'completed',
      outcome: 'completed',
    });
  }, 120_000);

  /*
   * Asking again while a request is still queued must not replace it: a
   * deferred intent carries the plan a later run resumes, and overwriting it
   * would discard work in order to ask for the work.
   */
  test('does not displace a request that is already waiting', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const candidate = await abandonedRelease(fixture);
    const stranger = path.join(layout.releasesRoot, 'left-here-by-somebody-else');
    await mkdir(stranger, { recursive: true });

    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);
    const deferred = await readReleaseGcStatus(fixture.options);
    expect(deferred.counts.deferred).toBe(1);

    /* The same request, not a second one. */
    await scheduleReleaseGc(fixture.options);
    expect((await readReleaseGcStatus(fixture.options)).counts).toMatchObject({
      deferred: 1,
      pending: 0,
    });

    await rm(stranger, { recursive: true });
    await runPendingReleaseGc(fixture.options);
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);

  /*
   * Deferral is waiting, not failing. Counting it against the abandonment
   * bound would give up on work whose only obstacle is a command nobody has
   * run yet — three releases and the reclaim is gone for good.
   */
  test('spends no attempt while it is waiting', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const candidate = await abandonedRelease(fixture);
    const stranger = path.join(layout.releasesRoot, 'left-here-by-somebody-else');
    await mkdir(stranger, { recursive: true });

    await scheduleReleaseGc(fixture.options);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await runPendingReleaseGc(fixture.options);
    }
    expect((await readReleaseGcStatus(fixture.options)).counts).toMatchObject({
      deferred: 1,
      abandoned: 0,
      failed: 0,
    });

    await rm(stranger, { recursive: true });
    await runPendingReleaseGc(fixture.options);
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);
});
