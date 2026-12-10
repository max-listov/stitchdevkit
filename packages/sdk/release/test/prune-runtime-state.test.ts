import { describe, expect, test } from 'bun:test';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { pruneRuntimeState } from '../src/engine/stages/prune-runtime-state.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function agedPath(target: string, minutes: number, file = false): Promise<void> {
  if (file) {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'x');
  } else {
    await mkdir(target, { recursive: true });
  }
  const moment = new Date(Date.now() - minutes * 60 * 1000);
  await utimes(target, moment, moment);
}

describe('runtime state pruning', () => {
  test('removes unretained runners, stale staging, logs and invocation pointers', async () => {
    const fixture = await createReleaseFixture();
    const keptSha = 'a'.repeat(40);
    const deadSha = 'b'.repeat(40);
    const project = boundReleaseProject({
      ...fixture.project,
      stateDirectories: [...fixture.project.stateDirectories, 'build-cache/frontend'],
      buildCaches: [
        {
          id: 'frontend',
          candidatePath: 'packages/frontend/.next/cache',
          statePath: 'build-cache/frontend',
          keyFiles: ['bun.lock'],
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: keptSha,
      project,
    });
    const layout = createReleaseLayout(options);

    const runnersRoot = path.join(layout.stateRoot, 'runtime', 'runners');
    await agedPath(path.join(runnersRoot, keptSha), 500);
    await agedPath(path.join(runnersRoot, deadSha), 500);
    const cacheRoot = path.join(layout.stateRoot, 'build-cache/frontend');
    await agedPath(path.join(cacheRoot, 'c'.repeat(64)), 500);
    await agedPath(path.join(cacheRoot, `${'c'.repeat(64)}.next-1234`), 120);
    await agedPath(path.join(cacheRoot, `${'c'.repeat(64)}.next-5678`), 5);
    await agedPath(
      path.join(layout.attemptsRoot, `${deadSha}-old.log.jsonl`),
      31 * 24 * 60,
      true,
    );
    await agedPath(path.join(layout.attemptsRoot, `${keptSha}-new.log.jsonl`), 60, true);
    await agedPath(
      path.join(layout.attemptsRoot, `${deadSha}-old.json`),
      31 * 24 * 60,
      true,
    );
    await agedPath(
      path.join(layout.invocationsRoot, '10000000-0000-4000-8000-000000000001.json'),
      31 * 24 * 60,
      true,
    );
    await agedPath(
      path.join(layout.invocationsRoot, '10000000-0000-4000-8000-000000000002.json'),
      60,
      true,
    );

    const report = await pruneRuntimeState({ project, layout, keep: new Set([keptSha]) });

    expect(report).toEqual({
      removedRunnerDirectories: 1,
      removedStaleBuildStaging: 1,
      removedAttemptLogs: 1,
      removedInvocationPointers: 1,
      removedSnapshotRefs: 0,
    });
    expect(await Bun.file(path.join(runnersRoot, keptSha, '.keep')).exists()).toBeFalse();
    const remainingRunners = await Array.fromAsync(
      new Bun.Glob('*').scan({ cwd: runnersRoot, onlyFiles: false }),
    );
    expect(remainingRunners).toEqual([keptSha]);
    const remainingCache = (
      await Array.fromAsync(new Bun.Glob('*').scan({ cwd: cacheRoot, onlyFiles: false }))
    ).sort();
    expect(remainingCache).toEqual(['c'.repeat(64), `${'c'.repeat(64)}.next-5678`]);
    const remainingAttempts = (
      await Array.fromAsync(
        new Bun.Glob('*').scan({ cwd: layout.attemptsRoot, onlyFiles: true }),
      )
    ).sort();
    /* The attempt verdicts stay forever; only the aged teed output goes. */
    expect(remainingAttempts).toEqual([
      `${keptSha}-new.log.jsonl`,
      `${deadSha}-old.json`,
    ]);
    expect(
      await Array.fromAsync(
        new Bun.Glob('*').scan({ cwd: layout.invocationsRoot, onlyFiles: true }),
      ),
    ).toEqual(['10000000-0000-4000-8000-000000000002.json']);
  });

  test('reports zeros when nothing exists yet', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject(fixture.project);
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: 'a'.repeat(40),
      project,
    });
    expect(
      await pruneRuntimeState({
        project,
        layout: createReleaseLayout(options),
        keep: new Set(),
      }),
    ).toEqual({
      removedRunnerDirectories: 0,
      removedStaleBuildStaging: 0,
      removedAttemptLogs: 0,
      removedInvocationPointers: 0,
      removedSnapshotRefs: 0,
    });
  });

  test('prunes snapshot refs whose release is no longer retained', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject(fixture.project);
    const options = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: fixture.sha,
      project,
    });
    const layout = createReleaseLayout(options);
    const spawnGit = async (args: string[]) => {
      const { exitCode, stdout } = await runProcess(
        ['git', ...args],
        layout.repositoryRoot,
      );
      expect(exitCode).toBe(0);
      return stdout;
    };
    const keptSha = await spawnGit(['rev-parse', 'HEAD']);
    await spawnGit(['update-ref', `refs/devkit/snapshots/${keptSha}`, keptSha]);
    const parent = await spawnGit(['rev-parse', 'HEAD']);
    const deadCommit = await spawnGit([
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'user.name=fixture',
      'commit-tree',
      `${parent}^{tree}`,
      '-p',
      parent,
      '-m',
      'dead snapshot',
    ]);
    await spawnGit(['update-ref', `refs/devkit/snapshots/${deadCommit}`, deadCommit]);

    const report = await pruneRuntimeState({
      project,
      layout,
      keep: new Set([keptSha]),
    });
    expect(report.removedSnapshotRefs).toBe(1);
    const remaining = await spawnGit([
      'for-each-ref',
      '--format=%(refname)',
      'refs/devkit/snapshots',
    ]);
    expect(remaining).toBe(`refs/devkit/snapshots/${keptSha}`);
  });
});
