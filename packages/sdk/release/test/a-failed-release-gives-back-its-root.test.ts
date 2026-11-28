import { describe, expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { readGitWorktreeInventory } from '../src/engine/worktree-inventory.ts';
import { createReleaseFixture } from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

/** One more commit on the publisher's branch, pushed, and its sha. */
async function nextCommit(publisherRoot: string, name: string): Promise<string> {
  await Bun.write(path.join(publisherRoot, `${name}.txt`), `${name}\n`);
  for (const args of [
    ['add', `${name}.txt`],
    ['commit', '-m', `${name} release`],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

/**
 * A release root as a run killed between `prepare` and `cleanup` leaves it: a
 * registered worktree carrying identity metadata and no activation evidence.
 *
 * Built by hand because that is the only way to hold the state still. Every
 * other route to it — a failed verification, a failed gate — now ends with the
 * run giving the root back, which is the point of the change this asserts
 * around.
 */
async function abandonRootAt(input: {
  repositoryRoot: string;
  releasesRoot: string;
  sha: string;
  templateMetadataPath: string;
  preparedAt: string;
}): Promise<string> {
  const root = path.join(input.releasesRoot, input.sha);
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'add', '--detach', root, input.sha],
    cwd: input.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const template: unknown = JSON.parse(
    await readFile(input.templateMetadataPath, 'utf8'),
  );
  await writeFile(
    path.join(root, '.release.json'),
    `${JSON.stringify(
      {
        ...(typeof template === 'object' && template !== null ? template : {}),
        sha: input.sha,
        preparedAt: input.preparedAt,
        activatedAt: null,
        processActivation: null,
        processActivationIntent: null,
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

/**
 * A release that fails before it can serve used to keep its checkout for good.
 *
 * Measured on a shared production host, 150 GB at 100% with zero bytes free: a
 * release failed at `verify` and rolled back correctly — the supervisor
 * returned to the previous revision and the application served again — while
 * 2.9 GB of checkout and build output stayed on disk. That is a failure feeding
 * itself, because the attempt failed *because* the host had no space. On that
 * host it was the database that ran out of room: Postgres could not write its
 * end-of-recovery checkpoint, panicked and looped, and every application on the
 * machine went down rather than only the one being released.
 *
 * The pin holding it was the invocation's own. An attempt is written as
 * `running` while its stages execute, so the failing run's cleanup read its own
 * record and pinned the root it had just abandoned — leaving the reclaim to the
 * next successful run, which on a full host is the run that never comes.
 */
describe('a release that never served gives back its root', () => {
  test('deferred GC reclaims the checkout laid down by a verification failure', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    healthy = false;
    const failedSha = await nextCommit(fixture.publisherRoot, 'broken');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: failedSha }),
      ),
    ).rejects.toThrow();

    const failed = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: failedSha,
    });
    await runPendingReleaseGc(failed);
    const layout = createReleaseLayout(failed);
    expect(await pathExists(layout.releaseRoot)).toBe(false);
  }, 120_000);

  /* The rollback target is untouched: this reclaims a checkout, not a release. */
  test('the release that serves after the rollback keeps its root', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    healthy = false;
    const failedSha = await nextCommit(fixture.publisherRoot, 'broken');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: failedSha }),
      ),
    ).rejects.toThrow();

    const layout = createReleaseLayout(first);
    expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
    expect(await pathExists(layout.releaseRoot)).toBe(true);
  }, 120_000);

  /* The registration goes with the directory, or the retry stops at 128. */
  test('the reclaimed root leaves no worktree registration behind', async () => {
    let healthy = true;
    const fixture = await manifestReleaseFixture(async () => {
      if (!healthy) throw new Error('fixture runtime is unhealthy');
    });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    healthy = false;
    const failedSha = await nextCommit(fixture.publisherRoot, 'broken');
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: failedSha }),
      ),
    ).rejects.toThrow();

    const failed = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: failedSha,
    });
    await runPendingReleaseGc(failed);
    const layout = createReleaseLayout(failed);
    const inventory = await readGitWorktreeInventory(layout.repositoryRoot);
    expect(inventory.has(path.resolve(layout.releaseRoot))).toBe(false);
  }, 120_000);
});

/**
 * The retention window counted directories, and the newest directory on a host
 * that has just failed a release is the one that failed.
 *
 * So a checkout nothing ever served took a generation slot and evicted a real
 * rollback target to do it. The bytes were only half the cost; the other half
 * was the good generation displaced by a tree that can never be rolled into,
 * because nothing in it ever ran.
 */
describe('a root nothing served does not hold a generation', () => {
  test('the abandoned root goes and the older real generation stays', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);
    const secondSha = await nextCommit(fixture.publisherRoot, 'second');
    const second = ReleaseOptionsSchema.parse({
      ...first,
      command: 'auto',
      sha: secondSha,
    });
    await runRelease(second);

    const abandonedSha = await nextCommit(fixture.publisherRoot, 'abandoned');
    const layout = createReleaseLayout(second);
    await runStageCommand({
      command: 'git',
      args: ['fetch', 'origin', 'main'],
      cwd: layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await abandonRootAt({
      repositoryRoot: layout.repositoryRoot,
      releasesRoot: layout.releasesRoot,
      sha: abandonedSha,
      templateMetadataPath: layout.metadataPath,
      preparedAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const report = await cleanupReleases(second);

    expect(report.reclaimedUnservedReleases).toEqual([abandonedSha]);
    expect(
      await pathExists(createReleaseLayout({ ...first, sha: abandonedSha }).releaseRoot),
    ).toBe(false);
    /* The generation the abandoned checkout used to evict. */
    expect(await pathExists(createReleaseLayout(first).releaseRoot)).toBe(true);
  }, 120_000);
});

/**
 * A release root is a `git worktree`, so deleting the directory leaves the
 * registration behind and the next `worktree add` for that path exits 128 — a
 * failure naming the command and not the remedy, which was `git worktree prune`
 * in the bare repository and knowable only from this engine's own source.
 *
 * The hand-deletion is not an exotic mistake. It is the obvious move for an
 * operator looking at a full disk holding a checkout nothing will ever serve.
 */
describe('a release root removed by hand does not poison the next attempt', () => {
  test('the next release at that sha prepares instead of failing at 128', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const first = ReleaseOptionsSchema.parse(fixture.options);
    await runRelease(first);

    const nextSha = await nextCommit(fixture.publisherRoot, 'retried');
    const layout = createReleaseLayout(first);
    await runStageCommand({
      command: 'git',
      args: ['fetch', 'origin', 'main'],
      cwd: layout.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const abandoned = await abandonRootAt({
      repositoryRoot: layout.repositoryRoot,
      releasesRoot: layout.releasesRoot,
      sha: nextSha,
      templateMetadataPath: layout.metadataPath,
      preparedAt: new Date().toISOString(),
    });
    /* Exactly what an operator does with `rm -rf`: the directory, not the registration. */
    await rm(abandoned, { recursive: true, force: true });
    expect(
      (await readGitWorktreeInventory(layout.repositoryRoot)).get(path.resolve(abandoned))
        ?.prunable,
    ).toBe(true);

    await runRelease(
      ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha: nextSha }),
    );

    expect(await getActiveReleaseSha(layout)).toBe(nextSha);
  }, 120_000);
});
