import { afterEach, describe, expect, test } from 'bun:test';
import { commit, git } from '../../../../test/fixtures/git.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { unservedCandidatesOfOtherCommits } from '../src/engine/stages/prepare-unserved.ts';
import { overrideReleaseCapacity } from '../src/release/capacity.ts';
import { CapacityRetentionPolicySchema } from '../src/release/capacity-retention-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

afterEach(() => {
  overrideReleaseCapacity(null);
});

/** One more commit on the publisher's branch, pushed, and its sha. */
async function nextCommit(publisherRoot: string, name: string): Promise<string> {
  await Bun.write(`${publisherRoot}/${name}.txt`, `${name}\n`);
  await git(publisherRoot, 'add', `${name}.txt`);
  await commit(publisherRoot, name);
  await git(publisherRoot, 'push', 'origin', 'main');
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

const unlimited = {
  highBytes: Number.MAX_SAFE_INTEGER,
  lowBytes: Number.MAX_SAFE_INTEGER,
};

/** A start floor no fixture disk can meet, so the run stops at the space judgement. */
const unreachableFloor = CapacityRetentionPolicySchema.parse({
  schemaVersion: 1,
  rollbackGenerations: 1,
  evidenceTtlDays: 30,
  minimumFreeBytes: 0,
  minimumStartFreeBytes: 1_000_000_000_000,
  highUsedPercent: 99,
  lowUsedPercent: 98,
  classBudgets: {
    release: unlimited,
    worktree: unlimited,
    'origin-object': unlimited,
    'prepare-cache': unlimited,
    'build-cache': unlimited,
    'gate-cache': unlimited,
    evidence: unlimited,
  },
});

/*
 * Reproduced from a consumer's release on a shared production host: an attempt stopped at
 * `migrate` before its first database change kept its 4.9 GB candidate for a retry of the same
 * commit, and the release of the fixed commit was refused `release-would-not-fit` until the
 * directory was removed by hand.
 */
describe('a candidate nothing served does not hold the release of another commit', () => {
  test('the next release reclaims it before judging the space, and keeps what serves', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const servingSha = await nextCommit(fixture.publisherRoot, 'serving');
    await runRelease(
      ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: servingSha }),
    );
    const abandonedSha = await nextCommit(fixture.publisherRoot, 'abandoned');
    const abandoned = ReleaseOptionsSchema.parse({
      ...first,
      command: 'rehearse',
      sha: abandonedSha,
    });
    await runRelease(abandoned);
    const abandonedLayout = createReleaseLayout(abandoned);
    expect((await readReleaseMetadata(abandonedLayout)).activatedAt).toBeNull();
    expect(await unservedCandidatesOfOtherCommits(abandoned, abandonedLayout)).toEqual(
      [],
    );

    const fixedSha = await nextCommit(fixture.publisherRoot, 'fixed');
    const fixed = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: fixedSha,
      project: boundReleaseProject({ ...fixture.project, retention: unreachableFloor }),
    });
    expect(await unservedCandidatesOfOtherCommits(fixed, abandonedLayout)).toEqual([
      abandonedSha,
    ]);
    expect(await pathExists(createReleaseLayout(first).releaseRoot)).toBe(true);
    overrideReleaseCapacity({ totalBytes: 1_000_000_000_000, freeBytes: 1_000 });

    await expect(runRelease(fixed)).rejects.toThrow('release-would-not-fit');

    expect(await pathExists(abandonedLayout.releaseRoot)).toBe(false);
    expect(
      await git(fixture.project.repositoryRoot, 'worktree', 'list', '--porcelain'),
    ).not.toContain(abandonedSha);
    expect(await getActiveReleaseSha(abandonedLayout)).toBe(servingSha);
    expect(
      await pathExists(createReleaseLayout({ ...first, sha: servingSha }).releaseRoot),
    ).toBe(true);
    expect(await pathExists(createReleaseLayout(first).releaseRoot)).toBe(true);
    expect(
      await pathExists(createReleaseLayout({ ...first, sha: fixedSha }).releaseRoot),
    ).toBe(false);
  }, 180_000);

  test('the release that met no room before the reclaim goes through after it', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const servingSha = await nextCommit(fixture.publisherRoot, 'serving');
    await runRelease(
      ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: servingSha }),
    );
    const abandonedSha = await nextCommit(fixture.publisherRoot, 'abandoned');
    const abandoned = ReleaseOptionsSchema.parse({
      ...first,
      command: 'rehearse',
      sha: abandonedSha,
    });
    await runRelease(abandoned);
    const abandonedRoot = createReleaseLayout(abandoned).releaseRoot;
    /* The disk has room only once the abandoned candidate is gone: its bytes are the difference. */
    overrideReleaseCapacity(async () => ({
      totalBytes: 2_000_000_000_000,
      freeBytes: (await pathExists(abandonedRoot)) ? 1_000 : 1_500_000_000_000,
    }));
    const fixedSha = await nextCommit(fixture.publisherRoot, 'fixed');
    const fixed = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: fixedSha,
      project: boundReleaseProject({ ...fixture.project, retention: unreachableFloor }),
    });

    await runRelease(fixed);

    expect(await pathExists(abandonedRoot)).toBe(false);
    expect(await getActiveReleaseSha(createReleaseLayout(fixed))).toBe(fixedSha);
  }, 180_000);
});
