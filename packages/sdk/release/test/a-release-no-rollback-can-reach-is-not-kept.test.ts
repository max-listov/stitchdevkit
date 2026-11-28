import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { rollbackReachRefusal } from '../src/engine/stages/rollback-reach.ts';
import { createReleaseFixture } from './project-fixture.ts';

/**
 * Three releases for a project that keeps three, the oldest sealed under the
 * identity an identity cutover left behind — and, as that cutover did on a real
 * node, with the old name rewritten inside its tracked files.
 */
async function releasedAfterCutover() {
  const fixture = await createReleaseFixture({ retainedReleases: 3 });
  const first = ReleaseOptionsSchema.parse(fixture.options);
  await runRelease(first);
  const next = async (name: string) => {
    await Bun.write(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
    for (const args of [
      ['add', `${name}.txt`],
      ['commit', '-m', name],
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
    await runRelease(ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha }));
    return sha;
  };
  const second = await next('second');
  const serving = await next('third');
  const root = (sha: string) => createReleaseLayout({ ...first, sha }).releaseRoot;
  const seal = async (sha: string, projectId: string) => {
    await mkdir(path.join(root(sha), '.release'), { recursive: true });
    await writeFile(
      path.join(root(sha), '.release/runtime-manifest.json'),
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
  await seal(serving, first.project.id);
  await seal(second, first.project.id);
  await seal(first.sha, 'legacy-product');
  /* The cutover's rewrite of a tracked file in the old release. */
  await writeFile(path.join(root(first.sha), 'bun.lock'), 'renamed-lock\n');
  const releases = async () =>
    (await readdir(createReleaseLayout(first).releasesRoot)).sort();
  return { first, second, serving, root, releases };
}

describe('a release no rollback can reach is not kept', () => {
  test('a release sealed under the old identity is removed, rewritten tracked file and all', async () => {
    const { first, second, serving, releases } = await releasedAfterCutover();
    expect(await releases()).toContain(first.sha);

    const report = await cleanupReleases(
      ReleaseOptionsSchema.parse({ ...first, sha: serving }),
    );

    expect(await releases()).toEqual([second, serving].sort());
    expect(
      report.candidates.find((candidate) => candidate.sha === first.sha),
    ).toMatchObject({
      outcome: 'removed',
      reason: expect.stringContaining('rollback-target-identity-differs'),
    });
    expect(report.retention).toMatchObject({ status: 'honoured', keptGenerations: 2 });
  }, 60_000);

  test('unknown untracked content still refuses, and the refusal is named rather than swallowed', async () => {
    const { first, serving, root, releases } = await releasedAfterCutover();
    await writeFile(path.join(root(first.sha), 'somebody-only-copy.sql'), 'data\n');

    await expect(
      cleanupReleases(ReleaseOptionsSchema.parse({ ...first, sha: serving })),
    ).rejects.toThrow(/Release cleanup partial: .*somebody-only-copy\.sql/);
    expect(await releases()).toContain(first.sha);
  }, 60_000);

  /*
   * A deployment that keeps a runner for the release it serves rolls back
   * through the target's runner; a release without one is refused there.
   */
  test('a release without the runner its deployment rolls back through is out of reach', async () => {
    const fixture = await createReleaseFixture();
    const layout = createReleaseLayout(ReleaseOptionsSchema.parse(fixture.options));
    const runner = (sha: string) =>
      path.join(layout.stateRoot, 'runtime/runners', sha, 'checksums.sha256');
    const reach = () =>
      rollbackReachRefusal({ layout, sha: 'b'.repeat(40), activeSha: 'a'.repeat(40) });

    /* Negative control: no runner for the serving release, so nothing is concluded. */
    expect(await reach()).toBeNull();
    await mkdir(path.dirname(runner('a'.repeat(40))), { recursive: true });
    await writeFile(runner('a'.repeat(40)), 'runner\n');
    expect(await reach()).toStartWith('rollback-target-runner-missing');
    await mkdir(path.dirname(runner('b'.repeat(40))), { recursive: true });
    await writeFile(runner('b'.repeat(40)), 'runner\n');
    expect(await reach()).toBeNull();
  });
});
