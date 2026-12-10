import { describe, expect, test } from 'bun:test';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CleanupReportSchema } from '../src/engine/cleanup-schema.ts';
import { prunePrepareCache } from '../src/engine/prepare-cache-save.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const digest = (fill: string) => fill.repeat(64 / fill.length);

async function directoryAgedMinutes(target: string, minutes: number): Promise<void> {
  await mkdir(target, { recursive: true });
  const moment = new Date(Date.now() - minutes * 60 * 1000);
  await utimes(target, moment, moment);
}

describe('prepare cache pruning', () => {
  test('keeps the most recently used entries and drops stale staging', async () => {
    const fixture = await createReleaseFixture();
    const stateRoot = path.join(fixture.root, 'prune-state');
    const cacheRoot = path.join(stateRoot, 'prepare-cache');
    const project = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock'],
        minimumColdPreparationDurationMs: 0,
        retainedEntries: 2,
      },
    });

    const oldest = digest('0');
    const older = digest('1');
    const recent = digest('2');
    const newest = digest('3');
    await directoryAgedMinutes(path.join(cacheRoot, oldest), 240);
    await directoryAgedMinutes(path.join(cacheRoot, older), 180);
    await directoryAgedMinutes(path.join(cacheRoot, recent), 20);
    await directoryAgedMinutes(path.join(cacheRoot, newest), 5);
    await directoryAgedMinutes(path.join(cacheRoot, `${digest('4')}.preparing-1-a`), 120);
    await directoryAgedMinutes(path.join(cacheRoot, `${digest('5')}.preparing-2-b`), 5);
    /* A plain file inside the cache root is not an entry and must survive. */
    await writeFile(path.join(cacheRoot, 'README'), 'not an entry');
    /* An orphaned manifest rewrite inside a retained entry. */
    const orphan = path.join(cacheRoot, newest, `.stitchkit-${'a'.repeat(24)}.tmp`);
    await writeFile(orphan, '{}');
    const staleMoment = new Date(Date.now() - 120 * 60 * 1000);
    await utimes(orphan, staleMoment, staleMoment);

    const report = await prunePrepareCache({ project, stateRoot });
    expect(report).toEqual({
      inspectedEntries: 4,
      retainedEntries: 2,
      removedEntries: 2,
      removedStaging: 2,
    });
    expect(await Bun.file(orphan).exists()).toBeFalse();
    const remaining = (
      await Array.fromAsync(new Bun.Glob('*').scan({ cwd: cacheRoot, onlyFiles: false }))
    ).sort();
    expect(remaining).toEqual(
      [recent, newest, `${digest('5')}.preparing-2-b`, 'README'].sort(),
    );
  });

  /*
   * A crashed verdict write leaves its temporary at the cache root rather than
   * inside an entry, and nothing else ever walks that directory — so if this
   * pass does not sweep it, one file per crash accumulates there forever.
   */
  test('sweeps a crashed verdict write once it is old enough to be crashed', async () => {
    const fixture = await createReleaseFixture();
    const stateRoot = path.join(fixture.root, 'prune-state');
    const cacheRoot = path.join(stateRoot, 'prepare-cache');
    const project = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock'],
        minimumColdPreparationDurationMs: 0,
        retainedEntries: 2,
      },
    });
    await mkdir(cacheRoot, { recursive: true });
    const abandoned = path.join(cacheRoot, `.stitchkit-${'a'.repeat(24)}.tmp`);
    const inFlight = path.join(cacheRoot, `.stitchkit-${'b'.repeat(24)}.tmp`);
    const settled = path.join(cacheRoot, '.prepare-cache-verdict.json');
    for (const file of [abandoned, inFlight, settled]) await writeFile(file, '{}');
    const staleMoment = new Date(Date.now() - 120 * 60 * 1000);
    await utimes(abandoned, staleMoment, staleMoment);

    const report = await prunePrepareCache({ project, stateRoot });
    expect(report.removedStaging).toBe(1);
    expect(await Bun.file(abandoned).exists()).toBeFalse();
    /* A write that is merely in progress is younger than the age floor. */
    expect(await Bun.file(inFlight).exists()).toBeTrue();
    /* And the verdict itself is not staging at all. */
    expect(await Bun.file(settled).exists()).toBeTrue();
  });

  test('reports zeros without a cache declaration or a cache directory', async () => {
    const fixture = await createReleaseFixture();
    const zeros = {
      inspectedEntries: 0,
      retainedEntries: 0,
      removedEntries: 0,
      removedStaging: 0,
    };
    expect(
      await prunePrepareCache({
        project: boundReleaseProject(fixture.project),
        stateRoot: path.join(fixture.root, 'missing-state'),
      }),
    ).toEqual(zeros);
    const declared = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'prepare-cache'],
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock'],
      },
    });
    expect(
      await prunePrepareCache({
        project: declared,
        stateRoot: path.join(fixture.root, 'missing-state'),
      }),
    ).toEqual(zeros);
  });

  test('parses historical four-operation cleanup reports', () => {
    const historical = CleanupReportSchema.parse({
      evidenceReference: null,
      inspectedReleases: 3,
      retainedReleases: 2,
      removedReleases: 1,
      interruptedCandidatesRemoved: 0,
      temporaryLinkRemoved: false,
      operations: [
        { id: 'inventory', durationMs: 1 },
        { id: 'release-removal', durationMs: 2 },
        { id: 'interrupted-candidates', durationMs: 3 },
        { id: 'temporary-link', durationMs: 4 },
      ],
    });
    expect(historical.retainedPrepareCacheEntries).toBe(0);
    expect(historical.removedPrepareCacheEntries).toBe(0);
    expect(historical.removedInvocationPointers).toBe(0);
    expect(() =>
      CleanupReportSchema.parse({
        ...historical,
        operations: [...historical.operations].reverse(),
      }),
    ).toThrow();
  });
});
