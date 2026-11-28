import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import {
  assertReleaseMovesForward,
  ForwardnessViolation,
} from '../src/product/production-forwardness.ts';
import { resolveReleaseSource } from '../src/transports/snapshot.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function commit(root: string, file: string, content: string): Promise<string> {
  await Bun.write(path.join(root, file), content);
  await runStageCommand({
    command: 'git',
    args: ['add', '--all'],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', file],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(root, 'rev-parse', 'HEAD');
}

async function createConfig() {
  const fixture = await createReleaseFixture();
  return {
    fixture,
    root: fixture.publisherRoot,
    config: defineReleaseDeployConfig({
      project: fixture.project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/runner.ts'),
    }),
  };
}

describe('production only moves forward', () => {
  /*
   * The half the relaxation must not touch, and which nothing asserted before
   * this file existed: an ordinary release may never abandon committed history
   * production is running.
   */
  test('refuses a release that abandons a commit production is running', async () => {
    const { root } = await createConfig();
    const first = await commit(root, 'one.txt', 'one');
    const second = await commit(root, 'two.txt', 'two');

    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: second,
        targetSha: first,
      }),
    ).rejects.toBeInstanceOf(ForwardnessViolation);
    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: second,
        targetSha: first,
      }),
    ).rejects.toThrow('would abandon 1 commit(s)');

    /* Forward and unchanged are both fine. */
    await assertReleaseMovesForward({
      repositoryRoot: root,
      branch: 'main',
      activeSha: first,
      targetSha: second,
    });
    await assertReleaseMovesForward({
      repositoryRoot: root,
      branch: 'main',
      activeSha: second,
      targetSha: second,
    });
  });

  test('a workspace snapshot is not history a release must carry', async () => {
    const { config, root } = await createConfig();
    const base = await git(root, 'rev-parse', 'HEAD');
    await Bun.write(path.join(root, 'workspace-change.txt'), 'changed');
    const snapshot = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    expect(snapshot.snapshotBase).toBe(base);

    /* The branch never moved for it, so the ordinary rule would refuse. */
    const ancestor = runProcessSync(
      ['git', 'merge-base', '--is-ancestor', snapshot.sha, base],
      root,
    );
    expect(ancestor.exitCode).not.toBe(0);

    /* The proper commit of the same fix releases without a merge. */
    const committed = await commit(root, 'workspace-change.txt', 'changed');
    await assertReleaseMovesForward({
      repositoryRoot: root,
      branch: 'main',
      activeSha: snapshot.sha,
      targetSha: committed,
    });
  });

  test('a chain of snapshots is excused, its branch history is not', async () => {
    const { config, root } = await createConfig();
    const beforeBase = await git(root, 'rev-parse', 'HEAD');
    await commit(root, 'base.txt', 'base');
    await Bun.write(path.join(root, 'workspace-change.txt'), 'first');
    const first = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    await Bun.write(path.join(root, 'workspace-change.txt'), 'second');
    const second = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: first.sha,
    });
    expect(second.snapshotParent).toBe(first.sha);

    const committed = await commit(root, 'workspace-change.txt', 'second');
    await assertReleaseMovesForward({
      repositoryRoot: root,
      branch: 'main',
      activeSha: second.sha,
      targetSha: committed,
    });

    /*
     * The branch commit the snapshots were taken over is still real history:
     * releasing anything before it abandons it, snapshots or no snapshots.
     */
    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: second.sha,
        targetSha: beforeBase,
      }),
    ).rejects.toThrow('would abandon');
  });

  /*
   * The third workspace snapshot is where keeping only the newest pair of refs broke: it
   * deleted the first snapshot's ref while its commit was still reachable from
   * what production runs, so the return read that commit as abandoned history
   * and production could be entered but never left.
   */
  test('a third workspace snapshot in a row still lets production return', async () => {
    const { config, root } = await createConfig();
    let active: string | null = null;
    for (const content of ['first', 'second', 'third']) {
      await Bun.write(path.join(root, 'workspace-change.txt'), content);
      const source = await resolveReleaseSource(config, {
        dirty: true,
        activeProductionSha: active,
      });
      active = source.sha;
    }
    if (!active) throw new Error('snapshot expected');

    const committed = await commit(root, 'workspace-change.txt', 'third');
    await assertReleaseMovesForward({
      repositoryRoot: root,
      branch: 'main',
      activeSha: active,
      targetSha: committed,
    });
  });

  test('a snapshot ref cannot excuse a commit that is on the branch', async () => {
    const { root } = await createConfig();
    const first = await commit(root, 'one.txt', 'one');
    const second = await commit(root, 'two.txt', 'two');
    /* This namespace is self-naming and pushed to origin: it is not authority. */
    await runStageCommand({
      command: 'git',
      args: ['update-ref', `refs/devkit/snapshots/${second}`, second],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });

    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: second,
        targetSha: first,
      }),
    ).rejects.toThrow('would abandon 1 commit(s)');
  });

  test('a commit this repository cannot read names which side is missing', async () => {
    const { root } = await createConfig();
    const head = await git(root, 'rev-parse', 'HEAD');

    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: 'd'.repeat(40),
        targetSha: head,
      }),
    ).rejects.toThrow(/production commit d{40} is unknown/);

    /* And the recovery for the case that actually happens is named. */
    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: 'd'.repeat(40),
        targetSha: head,
      }),
    ).rejects.toThrow('refs/devkit/snapshots');
  });

  test('a snapshot whose ref is gone is never excused', async () => {
    const { config, root } = await createConfig();
    await Bun.write(path.join(root, 'workspace-change.txt'), 'changed');
    const snapshot = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    const committed = await commit(root, 'workspace-change.txt', 'changed');
    /* Without its ref the commit is indistinguishable from abandoned history. */
    await runStageCommand({
      command: 'git',
      args: ['update-ref', '-d', `refs/devkit/snapshots/${snapshot.sha}`],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });

    await expect(
      assertReleaseMovesForward({
        repositoryRoot: root,
        branch: 'main',
        activeSha: snapshot.sha,
        targetSha: committed,
      }),
    ).rejects.toThrow('would abandon');
  });
});
