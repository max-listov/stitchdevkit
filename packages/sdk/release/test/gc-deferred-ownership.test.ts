import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc, scheduleReleaseGc } from '../src/engine/gc.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import { PREPARE_CACHE_VERDICT_FILE } from '../src/engine/prepare-cache-verdict.ts';
import { openCleanupRun } from '../src/engine/stages/cleanup/run.ts';
import { scanReleaseRoots } from '../src/engine/stages/cleanup/scan-releases.ts';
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

/** What is printed while `work` runs, line by line. */
async function linesOf(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...parts) => {
    lines.push(parts.join(' '));
  });
  try {
    await work();
  } finally {
    log.mockRestore();
  }
  return lines;
}

describe('maintenance that could not judge what is ours', () => {
  /*
   * The regression, in the place it was introduced. 0.55.0 began writing a
   * verdict beside the prepare cache entries, and that root is inventoried
   * against the shape of a cache key — 64 hex characters. A name the walk does
   * not recognise makes the artifact `ambiguous`, and one ambiguous artifact
   * then stopped the whole plan. So every node with a prepare cache stopped reclaiming anything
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
   * One name nobody can judge used to stop the whole selection. Measured on a production node at 96 %
   * of its disk: four generations no pin held stood beside one whose receipt an earlier engine had
   * written, seven cleanups in a row removed none of them, and the line blamed a registration that
   * was in order.
   */
  test('removes what it can judge beside what it cannot, and names that with its place', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const candidate = await abandonedRelease(fixture);
    const stranger = path.join(layout.releasesRoot, 'left-here-by-somebody-else');
    await mkdir(stranger, { recursive: true });

    await scheduleReleaseGc(fixture.options);
    const said = await linesOf(() => runPendingReleaseGc(fixture.options));

    expect(await pathExists(candidate)).toBeFalse();
    expect(await pathExists(stranger)).toBeTrue();
    expect((await readReleaseGcStatus(fixture.options)).latest[0]).toMatchObject({
      status: 'completed',
    });
    expect(said).toContain(
      `! not judged, so kept; remove each by hand once nothing needs it: ${stranger} (directory name is not an exact release SHA)`,
    );
  }, 120_000);

  /*
   * With nothing else to remove the run decided nothing, and it says so: finishing without error was
   * once written down as `completed`, and the request was then never looked at again.
   */
  test('waits when what it could not judge is all there is', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const stranger = path.join(layout.releasesRoot, 'left-here-by-somebody-else');
    await mkdir(stranger, { recursive: true });

    await scheduleReleaseGc(fixture.options);
    await runPendingReleaseGc(fixture.options);
    const deferred = await readReleaseGcStatus(fixture.options);
    expect(deferred.counts).toMatchObject({ deferred: 1, completed: 0 });
    expect(deferred.latest[0]).toMatchObject({ outcome: 'ambiguous-owner' });

    /* What arrives while it waits is judged by the same request, without waiting for a release. */
    const candidate = await abandonedRelease(fixture);
    await rm(stranger, { recursive: true });
    await runPendingReleaseGc(fixture.options);
    expect((await readReleaseGcStatus(fixture.options)).latest[0]).toMatchObject({
      status: 'completed',
      outcome: 'completed',
    });
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);

  /*
   * The schema of a receipt follows the engine. A release is judged by whose receipt it is, so one an
   * earlier engine wrote is still a release this one may remove.
   */
  test('a receipt of an earlier engine does not make its release corrupt, one of another release does', async () => {
    const fixture = await createReleaseFixture();
    const receiptOf = async (sha: string, receipt: string) => {
      const layout = createReleaseLayout({ ...fixture.options, sha });
      await mkdir(layout.releaseRoot, { recursive: true });
      await writeFile(
        layout.metadataPath,
        JSON.stringify({ sha, preparedAt: '2026-01-01T00:00:00.000Z' }),
      );
      await mkdir(path.dirname(layout.lifecycleReceiptPath), { recursive: true });
      await writeFile(layout.lifecycleReceiptPath, receipt);
    };
    const [earlier, foreign, torn] = ['5', '6', '7'].map((digit) => digit.repeat(40));
    if (!earlier || !foreign || !torn) throw new Error('three releases');
    await receiptOf(earlier, JSON.stringify({ sha: earlier, retired: { field: 1 } }));
    await receiptOf(foreign, JSON.stringify({ sha: earlier }));
    await receiptOf(torn, '{');
    const run = openCleanupRun({
      options: fixture.options,
      nodeGenerationCeiling: null,
      persistence: undefined,
      abandonedSha: undefined,
      deferredDeletes: [],
    });
    await scanReleaseRoots(run);
    expect(run.releases.map(({ sha }) => sha)).toEqual([earlier]);
    expect(run.candidates.map(({ sha }) => sha).sort()).toEqual([foreign, torn]);
  }, 120_000);

  test('a release says that more generations stand than are to be kept, and what stopped the last cleanup', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(fixture.options);
    const stand = async (digits: string) => {
      for (const digit of digits)
        await mkdir(path.join(layout.releasesRoot, digit.repeat(40)), {
          recursive: true,
        });
    };
    const kept = fixture.project.retainedReleases;
    await stand('abcdef0123456789'.slice(0, kept + 1));
    expect(await linesOf(() => scheduleReleaseGc(fixture.options))).toEqual([]);
    await stand('abcdef0123456789'.slice(0, kept + 2));
    const [line] = await linesOf(() => scheduleReleaseGc(fixture.options));
    expect(line).toStartWith(
      `! retention exceeded: ${kept + 2} releases stand on this node where ${kept} are to be kept`,
    );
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

    const candidate = await abandonedRelease(fixture);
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

    const candidate = await abandonedRelease(fixture);
    await rm(stranger, { recursive: true });
    await runPendingReleaseGc(fixture.options);
    expect(await pathExists(candidate)).toBeFalse();
  }, 120_000);
});
