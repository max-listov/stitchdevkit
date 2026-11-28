import { describe, expect, spyOn, test } from 'bun:test';
import { rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { discardReleaseCandidate } from '../src/artifact/candidate-discard.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout, pathExists } from '../src/engine/layout.ts';
import {
  activationIsSettled,
  readReleaseMetadata,
  readReleaseRetentionMetadata,
  writeReleaseMetadata,
} from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { readGitWorktreeInventory } from '../src/engine/worktree-inventory.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** A release root with one released generation and a prepared, idle candidate on top of it. */
async function preparedCandidate() {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  const initial = ReleaseOptionsSchema.parse(fixture.options);
  await runRelease(initial);
  const filename = 'candidate.txt';
  await Bun.write(path.join(fixture.publisherRoot, filename), 'candidate\n');
  for (const args of [
    ['add', filename],
    ['commit', '-m', 'candidate release'],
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
  const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const candidate = ReleaseOptionsSchema.parse({
    ...initial,
    command: 'rehearse',
    sha,
  });
  await runRelease(candidate);
  const layout = createReleaseLayout(candidate);
  return { initial, candidate, layout, sha };
}

/** The mark a failed activation leaves on the candidate it was bringing up. */
async function stampActivated(layout: ReturnType<typeof createReleaseLayout>) {
  await writeReleaseMetadata(layout, {
    ...(await readReleaseMetadata(layout)),
    activatedAt: new Date().toISOString(),
  });
}

describe('discard-candidate', () => {
  test('removes an idle prepared candidate and its worktree registration', async () => {
    const { candidate, layout, sha } = await preparedCandidate();
    expect(await pathExists(layout.releaseRoot)).toBeTrue();

    expect(await discardReleaseCandidate(candidate)).toEqual({
      status: 'discarded',
      sha,
      releaseRoot: layout.releaseRoot,
    });
    expect(await pathExists(layout.releaseRoot)).toBeFalse();
    expect(
      (await readGitWorktreeInventory(layout.repositoryRoot)).has(
        path.resolve(layout.releaseRoot),
      ),
    ).toBeFalse();
  }, 120_000);

  /*
   * `current` decides whether the candidate is what is serving. A link that points outside the
   * releases root, or cannot be read, is a layout the engine refuses; reading it as "no active
   * release" would delete a candidate on the strength of a guess.
   */
  test('refuses to discard while the current link cannot be understood', async () => {
    const { candidate, layout } = await preparedCandidate();
    await rm(layout.currentLink, { force: true });
    await symlink(path.dirname(layout.releasesRoot), layout.currentLink, 'dir');
    const complaints = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await discardReleaseCandidate(candidate)).toEqual({
        status: 'refused',
        sha: candidate.sha,
        reason: 'unreadable-state',
      });
      expect(complaints.mock.calls.map((call) => String(call[0]))).toEqual([
        'candidate-discard-unreadable: current release link',
      ]);
    } finally {
      complaints.mockRestore();
    }
    expect(await pathExists(layout.releaseRoot)).toBeTrue();
  }, 120_000);

  /* The release `current` names is the one that is serving, whatever else is asked. */
  test('refuses the release that is serving', async () => {
    const { initial } = await preparedCandidate();
    expect(await discardReleaseCandidate(initial)).toEqual({
      status: 'refused',
      sha: initial.sha,
      reason: 'serving',
    });
    expect(await pathExists(createReleaseLayout(initial).releaseRoot)).toBeTrue();
  }, 120_000);

  /*
   * A failed activation stamps `activatedAt` on a candidate the rollback has already left
   * behind. The stamp alone is not a binding: once the serving generation has settled its own
   * activation, nothing stands on the candidate and it can be removed.
   */
  test('discards a candidate whose failed activation was superseded by a settled one', async () => {
    const { initial, candidate, layout, sha } = await preparedCandidate();
    await stampActivated(layout);
    expect(
      activationIsSettled(
        await readReleaseRetentionMetadata(createReleaseLayout(initial)),
      ),
    ).toBeTrue();
    expect(await discardReleaseCandidate(candidate)).toEqual({
      status: 'discarded',
      sha,
      releaseRoot: layout.releaseRoot,
    });
    expect(await pathExists(layout.releaseRoot)).toBeFalse();
  }, 120_000);

  /* The same stamp, with the serving generation not settled: the candidate may still be what runs. */
  test('refuses a stamped candidate while the serving generation has not settled', async () => {
    const { initial, candidate, layout } = await preparedCandidate();
    await stampActivated(layout);
    const serving = createReleaseLayout(initial);
    await writeReleaseMetadata(serving, {
      ...(await readReleaseMetadata(serving)),
      processActivation: null,
    });
    expect(await discardReleaseCandidate(candidate)).toEqual({
      status: 'refused',
      sha: candidate.sha,
      reason: 'serving',
    });
    expect(await pathExists(layout.releaseRoot)).toBeTrue();
  }, 120_000);
});
