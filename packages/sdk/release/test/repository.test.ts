import { describe, expect, test } from 'bun:test';
import { readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import {
  publishExactGitSha,
  reconcileDeferredPublications,
} from '../src/transports/publication.ts';
import { assertReleaseRepository } from '../src/transports/snapshot.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function createConfig() {
  const fixture = await createReleaseFixture();
  return {
    fixture,
    config: defineReleaseDeployConfig({
      project: fixture.project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/runner.ts'),
    }),
  };
}

describe('release repository boundary', () => {
  test('accepts clean canonical HEAD and rejects working-tree bytes', async () => {
    const { fixture, config } = await createConfig();
    expect(await assertReleaseRepository(config)).toBe(fixture.sha);
    await Bun.write(path.join(fixture.publisherRoot, 'dirty.txt'), 'dirty\n');
    await expect(assertReleaseRepository(config)).rejects.toThrow(
      'Release repository is not clean',
    );
  });

  test('publishes one unpushed exact HEAD without force', async () => {
    const { fixture, config } = await createConfig();
    await Bun.write(path.join(fixture.publisherRoot, 'next.txt'), 'next\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'next.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'next release'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const sha = await assertReleaseRepository(config);
    await publishExactGitSha(config, sha, {
      snapshot: false,
      allowDeferred: false,
    });
    const remote = await git(
      fixture.publisherRoot,
      'ls-remote',
      'origin',
      'refs/heads/main',
    );
    expect(remote).toBe(`${sha}\trefs/heads/main`);
  });

  test('a release behind the branch it is on is published without moving the branch back', async () => {
    const { fixture, config } = await createConfig();
    const tagged = await assertReleaseRepository(config);
    /* A commit that delivers nothing new reaches origin after the release was tagged. */
    await Bun.write(path.join(fixture.publisherRoot, 'task.md'), 'task\n');
    await git(fixture.publisherRoot, 'add', 'task.md');
    await git(fixture.publisherRoot, 'commit', '--quiet', '-m', 'docs: task header');
    await git(fixture.publisherRoot, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
    const head = (await git(fixture.publisherRoot, 'rev-parse', 'HEAD')).trim();
    const publication = await publishExactGitSha(config, tagged, {
      snapshot: false,
      allowDeferred: false,
    });
    expect(publication).toMatchObject({
      status: 'published',
      targetRef: 'refs/heads/main',
    });
    const remote = await git(
      fixture.publisherRoot,
      'ls-remote',
      'origin',
      'refs/heads/main',
    );
    expect(remote).toBe(`${head}\trefs/heads/main`);
  });

  test('rejects a diverged branch and preserves remote HEAD', async () => {
    const { fixture, config } = await createConfig();
    const peerRoot = path.join(fixture.root, 'peer');
    await runStageCommand({
      command: 'git',
      args: ['clone', path.join(fixture.root, 'upstream.git'), peerRoot],
      cwd: fixture.root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['config', 'user.email', 'release-test@example.com'],
      cwd: peerRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['config', 'user.name', 'Release Test'],
      cwd: peerRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await Bun.write(path.join(peerRoot, 'peer.txt'), 'peer\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'peer.txt'],
      cwd: peerRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'peer release'],
      cwd: peerRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: peerRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const remoteSha = await git(peerRoot, 'rev-parse', 'HEAD');

    await Bun.write(path.join(fixture.publisherRoot, 'local.txt'), 'local\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'local.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'local release'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const localSha = await assertReleaseRepository(config);
    await expect(
      publishExactGitSha(config, localSha, {
        snapshot: false,
        allowDeferred: false,
      }),
    ).rejects.toThrow();
    const remote = await git(
      fixture.publisherRoot,
      'ls-remote',
      'origin',
      'refs/heads/main',
    );
    expect(remote).toBe(`${remoteSha}\trefs/heads/main`);
  });

  test('a local release records and later clears exact-SHA publication debt', async () => {
    const { fixture, config } = await createConfig();
    await Bun.write(path.join(fixture.publisherRoot, 'outage.txt'), 'outage\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'outage.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'outage release'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const sha = await assertReleaseRepository(config);
    const upstreamRoot = path.join(fixture.root, 'upstream.git');
    const offlineRoot = path.join(fixture.root, 'upstream.offline');
    await rename(upstreamRoot, offlineRoot);
    const publication = await publishExactGitSha(config, sha, {
      snapshot: false,
      allowDeferred: true,
    });
    expect(publication.status).toBe('deferred');
    expect(publication.publishDeferred).toBeTrue();
    const intents = await readdir(
      path.join(releaseRuntimeRoot(config.project), 'state/runtime/publish-intents'),
    );
    expect(intents).toEqual([`${sha}.json`]);

    await rename(offlineRoot, upstreamRoot);
    expect(await reconcileDeferredPublications(config)).toBe(1);
    expect(
      await readdir(
        path.join(releaseRuntimeRoot(config.project), 'state/runtime/publish-intents'),
      ),
    ).toEqual([]);
    const remote = await git(
      fixture.publisherRoot,
      'ls-remote',
      'origin',
      'refs/heads/main',
    );
    expect(remote).toBe(`${sha}\trefs/heads/main`);
  });
});
