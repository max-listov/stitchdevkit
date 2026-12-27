import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { readdirOrEmpty } from '../../src/fs-presence.ts';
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

  test('an untracked file in a path outside every shipped byte leaves the tree clean', async () => {
    const { fixture, config } = await createConfig();
    const declared = defineReleaseDeployConfig({
      ...config,
      project: { ...config.project, impact: { ignoredPaths: ['docs/**'] } },
    });
    await mkdir(path.join(fixture.publisherRoot, 'docs/backlog/inbox'), {
      recursive: true,
    });
    await Bun.write(
      path.join(fixture.publisherRoot, 'docs/backlog/inbox/2026-12-03-handed-over.md'),
      '# delivered while the release ran\n',
    );
    expect(await assertReleaseRepository(declared)).toBe(fixture.sha);
    /* Negative control: the same file without the declaration still refuses. */
    await expect(assertReleaseRepository(config)).rejects.toThrow(
      'Release repository is not clean:\n?? docs/backlog/inbox/2026-12-03-handed-over.md',
    );
  });

  test('an untracked file in a shipped path and a changed tracked file in an ignored one still refuse', async () => {
    const { fixture, config } = await createConfig();
    const declared = defineReleaseDeployConfig({
      ...config,
      project: { ...config.project, impact: { ignoredPaths: ['docs/**', 'scripts/**'] } },
    });
    await Bun.write(
      path.join(fixture.publisherRoot, 'packages/app/new.ts'),
      'export {};\n',
    );
    await expect(assertReleaseRepository(declared)).rejects.toThrow(
      'Release repository is not clean:\n?? packages/app/new.ts',
    );
    await rm(path.join(fixture.publisherRoot, 'packages'), { recursive: true });
    const tracked = (await git(fixture.publisherRoot, 'ls-files', 'scripts'))
      .trim()
      .split('\n')[0];
    if (!tracked) throw new Error('the fixture tracks no file under scripts/');
    await Bun.write(path.join(fixture.publisherRoot, tracked), '// changed\n');
    /* A tracked change begins its porcelain line with a space: the path must come out whole. */
    await expect(assertReleaseRepository(declared)).rejects.toThrow(
      `Release repository is not clean:\n M ${tracked}`,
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
      mode: 'direct',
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
      mode: 'direct',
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

  test('a release of a repository with no origin owes nothing, and one after another goes through', async () => {
    const { fixture, config } = await createConfig();
    const sha = await assertReleaseRepository(config);
    await git(fixture.publisherRoot, 'remote', 'remove', 'origin');
    const intents = path.join(
      releaseRuntimeRoot(config.project),
      'state/runtime/publish-intents',
    );
    const local = { snapshot: false, mode: 'local' } as const;
    for (let release = 0; release < 2; release += 1)
      expect(await publishExactGitSha(config, sha, local)).toEqual({
        status: 'no-remote',
        targetRef: 'refs/heads/main',
        publishDeferred: false,
        failure: null,
      });
    expect(await readdirOrEmpty(intents)).toEqual([]);
    /* The node keeps the source of a release that travels to it; a hosted run would have none to read. */
    const travelling = (mode: 'direct' | 'actions') =>
      publishExactGitSha(config, sha, { snapshot: false, mode });
    expect(await travelling('direct')).toMatchObject({ status: 'no-remote' });
    await expect(travelling('actions')).rejects.toThrow('origin');
    /* An origin that is named and does not answer is a debt, and it stops the next release. */
    const gone = path.join(fixture.root, 'gone.git');
    await git(config.project.repositoryRoot, 'remote', 'remove', 'origin').catch(
      () => null,
    );
    await git(fixture.publisherRoot, 'remote', 'add', 'origin', gone);
    expect(await publishExactGitSha(config, sha, local)).toMatchObject({
      status: 'deferred',
    });
    await expect(publishExactGitSha(config, sha, local)).rejects.toThrow('gone.git');
    /* The checkout that names the origin pays the debt; the node's own repository names none. */
    await git(fixture.root, 'init', '--quiet', '--bare', gone);
    expect(await reconcileDeferredPublications(config)).toBe(1);
    expect(await readdirOrEmpty(intents)).toEqual([]);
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
        mode: 'direct',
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
      mode: 'local',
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
