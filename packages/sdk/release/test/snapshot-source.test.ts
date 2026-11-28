import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { resolveReleaseSource } from '../src/transports/snapshot.ts';
import { SNAPSHOT_REF_PREFIX } from '../src/transports/snapshot-tree.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function createConfig() {
  const fixture = await createReleaseFixture();
  const root = fixture.publisherRoot;
  /* Committed: a source and its derived file, deliberately already stale. */
  await Bun.write(path.join(root, 'source.txt'), 'base');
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
    args: ['commit', '-m', 'derived'],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const head = await git(root, 'rev-parse', 'HEAD');
  const project = fixture.project;
  return {
    fixture,
    head,
    root,
    config: defineReleaseDeployConfig({
      project,
      projectRoot: root,
      artifactRoot: path.join(fixture.root, 'artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    }),
  };
}

async function snapshotRefs(root: string): Promise<string> {
  return git(root, 'for-each-ref', '--format=%(refname)', 'refs/devkit/snapshots');
}

async function gitExitCode(root: string, ...args: string[]): Promise<number> {
  return (await runProcess(['git', ...args], root)).exitCode;
}

async function ownerState(root: string): Promise<Record<string, string>> {
  return {
    status: await git(root, 'status', '--porcelain=v1'),
    index: await git(root, 'diff', '--cached', '--binary'),
    worktree: await git(root, 'diff', '--binary'),
    source: await Bun.file(path.join(root, 'source.txt')).text(),
    untracked: await Bun.file(path.join(root, 'untracked.txt')).text(),
  };
}

async function installSealFailingGit(root: string): Promise<string> {
  const realGit = Bun.which('git');
  if (!realGit) throw new Error('git is required');
  const bin = path.join(path.dirname(root), 'seal-failure-bin');
  await mkdir(bin, { recursive: true });
  const wrapper = path.join(bin, 'git');
  await Bun.write(
    wrapper,
    [
      '#!/usr/bin/env bun',
      'const args = Bun.argv.slice(2);',
      "const messageIndex = args.indexOf('-m');",
      'const message = messageIndex === -1 ? null : args[messageIndex + 1];',
      "if (await Bun.file('.fail-snapshot-seal').exists() && message?.startsWith('devkit snapshot of ')) process.exit(86);",
      `const child = Bun.spawn([${JSON.stringify(realGit)}, ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });`,
      'process.exit(await child.exited);',
      '',
    ].join('\n'),
  );
  await chmod(wrapper, 0o755);
  return wrapper;
}

describe('the source a deploy names', () => {
  test('continues a trusted active snapshot instead of creating a sibling', async () => {
    const { config, root, head } = await createConfig();
    await Bun.write(path.join(root, 'source.txt'), 'first');
    await Bun.write(path.join(root, 'reviewed.txt'), 'staged owner bytes\n');
    await Bun.write(path.join(root, 'untracked.txt'), 'untracked owner bytes\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'reviewed.txt'],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const branchBefore = await git(root, 'rev-parse', 'refs/heads/main');
    const indexBefore = await git(root, 'diff', '--cached', '--binary');

    const first = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    await Bun.write(path.join(root, 'source.txt'), 'second');
    const second = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: first.sha,
    });

    expect(first.snapshotParent).toBe(head);
    expect(second.snapshotBase).toBe(head);
    expect(second.snapshotParent).toBe(first.sha);
    expect(
      await gitExitCode(root, 'merge-base', '--is-ancestor', first.sha, second.sha),
    ).toBe(0);
    expect(await git(root, 'diff', '--name-only', first.sha, second.sha)).toBe(
      'source.txt',
    );
    expect(await git(root, 'show', `${second.sha}:source.txt`)).toBe('second');
    expect(await git(root, 'rev-parse', 'refs/heads/main')).toBe(branchBefore);
    expect(await git(root, 'diff', '--cached', '--binary')).toBe(indexBefore);
    expect(await Bun.file(path.join(root, 'source.txt')).text()).toBe('second');
    expect(await Bun.file(path.join(root, 'untracked.txt')).text()).toBe(
      'untracked owner bytes\n',
    );
    expect((await snapshotRefs(root)).split('\n').sort()).toEqual(
      [
        `${SNAPSHOT_REF_PREFIX}/${first.sha}`,
        `${SNAPSHOT_REF_PREFIX}/${second.sha}`,
      ].sort(),
    );
  });

  test('merges an independently advanced branch after the active snapshot', async () => {
    const { config, root } = await createConfig();
    await Bun.write(path.join(root, 'source.txt'), 'first');
    const first = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '--allow-empty', '-m', 'branch advanced'],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const branchBase = await git(root, 'rev-parse', 'HEAD');
    await Bun.write(path.join(root, 'source.txt'), 'second');

    const second = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: first.sha,
    });

    expect(second.snapshotBase).toBe(branchBase);
    expect(second.snapshotParent).toBe(first.sha);
    expect(await git(root, 'rev-list', '--parents', '-n', '1', second.sha)).toBe(
      `${second.sha} ${first.sha} ${branchBase}`,
    );
    expect(
      await gitExitCode(root, 'merge-base', '--is-ancestor', first.sha, second.sha),
    ).toBe(0);
    expect(
      await gitExitCode(root, 'merge-base', '--is-ancestor', branchBase, second.sha),
    ).toBe(0);
  });

  test('refuses unavailable and incompatible active production before naming a snapshot', async () => {
    const { config, root } = await createConfig();
    await Bun.write(path.join(root, 'source.txt'), 'workspace-change');
    const missing = 'f'.repeat(40);
    await expect(
      resolveReleaseSource(config, {
        dirty: true,
        activeProductionSha: missing,
      }),
    ).rejects.toThrow(`Active production commit is unavailable locally: ${missing}`);
    expect(await snapshotRefs(root)).toBe('');

    const emptyTree = await git(root, 'mktree');
    const orphan = await git(root, 'commit-tree', emptyTree, '-m', 'orphan');
    await runStageCommand({
      command: 'git',
      args: ['update-ref', `${SNAPSHOT_REF_PREFIX}/${orphan}`, orphan],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await expect(
      resolveReleaseSource(config, {
        dirty: true,
        activeProductionSha: orphan,
      }),
    ).rejects.toThrow('Active production snapshot is incompatible');
    expect(await snapshotRefs(root)).toBe(`${SNAPSHOT_REF_PREFIX}/${orphan}`);
  });

  test('a clean tree is never written to', async () => {
    const { config, root, head } = await createConfig();

    const source = await resolveReleaseSource(config, {
      dirty: false,
      activeProductionSha: null,
    });

    expect(source).toEqual({
      sha: head,
      headSha: head,
      snapshotBase: null,
      snapshotParent: null,
    });
    expect(await snapshotRefs(root)).toBe('');
  });

  test('a snapshot of a dirty tree rewrites nothing in it', async () => {
    const { config, root } = await createConfig();
    await Bun.write(path.join(root, 'source.txt'), 'workspace-change');

    const source = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });

    expect(await Bun.file(path.join(root, 'source.txt')).text()).toBe('workspace-change');
    expect(await git(root, 'show', `${source.sha}:source.txt`)).toBe('workspace-change');
  });

  test('a seal failure preserves owner state and the last good snapshot', async () => {
    const { config, root } = await createConfig();
    await Bun.write(path.join(root, 'source.txt'), 'first');
    const lastGood = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    const lastGoodRefs = await snapshotRefs(root);
    expect(lastGoodRefs).toContain(lastGood.sha);

    await Bun.write(path.join(root, 'source.txt'), 'next');
    await Bun.write(path.join(root, 'reviewed.txt'), 'staged owner bytes\n');
    await Bun.write(path.join(root, 'untracked.txt'), 'untracked owner bytes\n');
    await runStageCommand({
      command: 'git',
      args: ['add', 'reviewed.txt'],
      cwd: root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const sealMarker = path.join(root, '.fail-snapshot-seal');
    await Bun.write(sealMarker, 'fail');
    const before = await ownerState(root);
    const gitExecutable = await installSealFailingGit(root);
    await expect(
      resolveReleaseSource(config, {
        dirty: true,
        activeProductionSha: lastGood.sha,
        gitExecutable,
      }),
    ).rejects.toThrow('Command failed (86)');

    expect(await ownerState(root)).toEqual(before);
    expect(await snapshotRefs(root)).toBe(lastGoodRefs);
    await rm(sealMarker);

    const retried = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: lastGood.sha,
    });
    expect(await git(root, 'show', `${retried.sha}:source.txt`)).toBe('next');
    expect((await snapshotRefs(root)).split('\n').sort()).toEqual(
      [
        `${SNAPSHOT_REF_PREFIX}/${lastGood.sha}`,
        `${SNAPSHOT_REF_PREFIX}/${retried.sha}`,
      ].sort(),
    );
  });
});
