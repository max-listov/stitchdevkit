import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  requireProcessSync,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { takeRunScratchRoot } from '../../src/run-scratch-root.ts';
import { writeRunScratchOwner } from '../../test/fixtures/run-scratch-owner.ts';
import { runLocalReleaseCheck } from '../src/runner/local-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { git, indexBytes } from './fixtures/local-check-index.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

describe('isolated local release check', () => {
  test('checks current tracked and untracked bytes without changing owner Git state', async () => {
    const fixture = await createLoopbackDeployFixture();
    const buildFile = path.join(fixture.projectRoot, 'scripts/build.ts');
    await writeFile(buildFile, 'console.log("staged")\n');
    requireProcessSync(['git', 'add', 'scripts/build.ts'], fixture.projectRoot);
    await writeFile(buildFile, 'console.log("working bytes")\n');
    await chmod(buildFile, 0o755);
    await unlink(path.join(fixture.projectRoot, 'scripts/runner.ts'));
    await writeFile(path.join(fixture.projectRoot, 'untracked.ts'), 'export {}\n');
    await symlink('untracked.ts', path.join(fixture.projectRoot, 'linked.ts'));
    const ownerModule = path.join(fixture.projectRoot, 'node_modules/sentinel/index.js');
    await mkdir(path.dirname(ownerModule), { recursive: true });
    await writeFile(ownerModule, 'owner-only\n');
    const ownerModuleBefore = await stat(ownerModule);
    const before = {
      head: await git(fixture.projectRoot, 'rev-parse', 'HEAD'),
      refs: await git(fixture.projectRoot, 'show-ref'),
      index: await git(fixture.projectRoot, 'diff', '--cached'),
      status: await git(
        fixture.projectRoot,
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
      ),
      worktrees: await git(fixture.projectRoot, 'worktree', 'list', '--porcelain'),
      objects: await git(fixture.projectRoot, 'count-objects', '-v'),
      indexBytes: await indexBytes(fixture.projectRoot),
    };

    const result = await runLocalReleaseCheck({
      project: boundReleaseProject({
        ...fixture.config.project,
        commands: {
          ...fixture.config.project.commands,
          install: {
            ...fixture.config.project.commands.install,
            buildResourceLimits: { memoryMb: 256 },
          },
        },
      }),
      projectRoot: fixture.projectRoot,
    });

    expect(result).toMatchObject({
      kind: 'local-check',
      transferable: false,
      trackedChanges: 2,
      untrackedFiles: 2,
    });
    expect(await git(fixture.projectRoot, 'rev-parse', 'HEAD')).toBe(before.head);
    expect(await git(fixture.projectRoot, 'show-ref')).toBe(before.refs);
    expect(await git(fixture.projectRoot, 'diff', '--cached')).toBe(before.index);
    expect(
      await git(fixture.projectRoot, 'status', '--porcelain=v1', '--untracked-files=all'),
    ).toBe(before.status);
    expect(await git(fixture.projectRoot, 'worktree', 'list', '--porcelain')).toBe(
      before.worktrees,
    );
    /* The snapshot of the dirty tree was written, and not into the owner's object store. */
    expect(await git(fixture.projectRoot, 'count-objects', '-v')).toBe(before.objects);
    expect(await indexBytes(fixture.projectRoot)).toEqual(before.indexBytes);
    expect(await readFile(ownerModule, 'utf8')).toBe('owner-only\n');
    expect((await stat(ownerModule)).ino).toBe(ownerModuleBefore.ino);
  });

  test('preserves exact staged bytes when a release gate fails', async () => {
    const fixture = await createLoopbackDeployFixture();
    const reviewed = path.join(fixture.projectRoot, 'scripts/build.ts');
    await writeFile(reviewed, 'console.log("reviewed")\n');
    requireProcessSync(['git', 'add', 'scripts/build.ts'], fixture.projectRoot);
    await writeFile(reviewed, 'console.log("unstaged")\n');
    await writeFile(path.join(fixture.projectRoot, 'untracked.ts'), 'export {}\n');
    const before = await indexBytes(fixture.projectRoot);
    const project = boundReleaseProject({
      ...fixture.config.project,
      componentCommands: {
        builds: fixture.config.project.componentCommands?.builds ?? {},
        gates: {
          failure: {
            executable: 'bun',
            args: ['-e', 'process.exit(23)'],
            phase: 'validate',
            dependsOn: [],
          },
        },
      },
    });
    await expect(
      runLocalReleaseCheck({ project, projectRoot: fixture.projectRoot }),
    ).rejects.toThrow('Release gate wave 1 failed');
    expect(await indexBytes(fixture.projectRoot)).toEqual(before);
  });

  test('preserves exact staged bytes when isolated candidate capture is interrupted', async () => {
    const fixture = await createLoopbackDeployFixture();
    const reviewed = path.join(fixture.projectRoot, 'scripts/build.ts');
    await writeFile(reviewed, 'console.log("reviewed")\n');
    requireProcessSync(['git', 'add', 'scripts/build.ts'], fixture.projectRoot);
    await writeFile(reviewed, 'console.log("unstaged")\n');
    const before = await indexBytes(fixture.projectRoot);
    const scratch = await tempRoot('devkit-index-interrupt-');
    const marker = path.join(scratch, 'ready');
    const isolatedIndex = path.join(scratch, 'capture.index');
    const script = [
      `const cwd=${JSON.stringify(fixture.projectRoot)};`,
      `const env={...Bun.env,GIT_INDEX_FILE:${JSON.stringify(isolatedIndex)}};`,
      `for(const args of [['read-tree','HEAD'],['status','--porcelain=v1','--untracked-files=all'],['add','--all']]) { const child=Bun.spawn(['git',...args],{cwd,env,stdout:'ignore',stderr:'ignore'}); if(await child.exited!==0) process.exit(2); }`,
      `await Bun.write(${JSON.stringify(marker)},'ready');`,
      'await Bun.sleep(30_000);',
    ].join('');
    const child = spawnUnderTest([process.execPath, '-e', script], {
      cwd: fixture.projectRoot,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    await until(() => Bun.file(marker).exists(), 5_000);
    expect(await Bun.file(marker).exists()).toBeTrue();
    child.kill('SIGTERM');
    expect(await child.exited).not.toBe(0);
    expect(await indexBytes(fixture.projectRoot)).toEqual(before);
  });

  test('fails closed when install rewrites exact captured inputs', async () => {
    const fixture = await createLoopbackDeployFixture();
    const before = await Bun.file(path.join(fixture.projectRoot, 'package.json')).text();
    const project = {
      ...fixture.config.project,
      commands: {
        ...fixture.config.project.commands,
        install: {
          executable: 'bun',
          args: ['-e', 'await Bun.write("package.json", "{}\\n")'],
        },
      },
    };
    await expect(
      runLocalReleaseCheck({ project, projectRoot: fixture.projectRoot }),
    ).rejects.toThrow('Exact install changed captured source/lock inputs');
    expect(await Bun.file(path.join(fixture.projectRoot, 'package.json')).text()).toBe(
      before,
    );
  });

  test('does not resolve a package from owner ancestors or Bun fallback install', async () => {
    const fixture = await createLoopbackDeployFixture();
    const phantom = path.join(fixture.root, 'node_modules/phantom');
    await mkdir(phantom, { recursive: true });
    await writeFile(
      path.join(phantom, 'package.json'),
      '{"name":"phantom","exports":"./index.js"}\n',
    );
    await writeFile(path.join(phantom, 'index.js'), 'export default true;\n');
    await writeFile(
      path.join(fixture.projectRoot, 'scripts/build.ts'),
      'import "phantom";\nconsole.log("ambient package must not resolve");\n',
    );

    await expect(
      runLocalReleaseCheck({
        project: fixture.config.project,
        projectRoot: fixture.projectRoot,
      }),
    ).rejects.toThrow(/phantom|Cannot find package/);
  });

  test('preserves a product gate failure when the candidate git directory disappears', async () => {
    const fixture = await createLoopbackDeployFixture();
    const componentCommands = fixture.config.project.componentCommands;
    if (!componentCommands) throw new Error('fixture component commands are missing');
    const project = boundReleaseProject({
      ...fixture.config.project,
      componentCommands: {
        ...componentCommands,
        builds: {
          fixture: {
            executable: 'bun',
            args: [
              '-e',
              'import { rm } from "node:fs/promises"; await rm(".git", {recursive:true, force:true}); throw new Error("primary-product-gate-failure")',
            ],
          },
        },
      },
    });

    await expect(
      runLocalReleaseCheck({ project, projectRoot: fixture.projectRoot }),
    ).rejects.toThrow('primary-product-gate-failure');
    const worktrees = await git(fixture.projectRoot, 'worktree', 'list', '--porcelain');
    expect(worktrees).not.toContain('devkit-local-check-');
  });

  test('restores a valid warm dependency entry without running install', async () => {
    const fixture = await createLoopbackDeployFixture();
    const localStateRoot = path.join(fixture.root, 'local-check-state');
    const project = boundReleaseProject({
      ...fixture.config.project,
      stateDirectories: [...fixture.config.project.stateDirectories, 'prepare-cache'],
      commands: {
        ...fixture.config.project.commands,
        install: {
          executable: 'bun',
          args: [
            '-e',
            'import { mkdir } from "node:fs/promises"; await Bun.sleep(1000); await mkdir("node_modules/pkg", {recursive:true}); await Bun.write("node_modules/pkg/index.js", "cached")',
          ],
        },
      },
      prepareCache: {
        id: 'dependencies',
        candidatePaths: ['node_modules'],
        statePath: 'prepare-cache',
        keyFiles: ['bun.lock', 'package.json'],
        minimumColdPreparationDurationMs: 0,
        retainedEntries: 2,
      },
    });

    const cold = await runLocalReleaseCheck({
      project,
      projectRoot: fixture.projectRoot,
      localStateRoot,
    });
    const warm = await runLocalReleaseCheck({
      project,
      projectRoot: fixture.projectRoot,
      localStateRoot,
    });

    expect(cold.cache.hit).toBeFalse();
    expect(cold.cache.installDurationMs).toBeGreaterThanOrEqual(1_000);
    expect(warm.cache).toMatchObject({ hit: true, decision: 'restored' });
    expect(warm.cache.installDurationMs).toBeNull();
    /*
     * Restore must be a fraction of an install, not a stopwatch duel. The
     * fixture's install is 1s, so the proportional budget remains meaningful
     * from a shared machine; the floor keeps the claim ("restore is cheap")
     * without asserting scheduler luck.
     */
    expect(warm.cache.restoreDurationMs).toBeLessThanOrEqual(
      Math.min(
        10_000,
        Math.max(250, Math.floor((cold.cache.installDurationMs ?? 0) * 0.2)),
      ),
    );
    /*
     * The budget this protects is asserted above, in milliseconds, on the thing
     * being measured. The harness bound must be larger than it, or it fires
     * first and the assertion never gets to judge.
     */
  }, 120_000);
});

/**
 * Scratch left by a run that was killed, and who is answerable for taking it.
 *
 * This module used to sweep its own by an age rule written here — six hours, on
 * the theory that no live check runs that long. That was a second
 * implementation of something the workspace already had, and the one it already
 * had decides by whether the owning process is still ALIVE, which is the
 * question the age rule was approximating badly in both directions: a dead
 * run's 4.0 GB sat there for six hours, and a genuinely slow one was eligible
 * for deletion out from under itself.
 *
 * So what is asserted here is the WIRING — that this check takes its tree
 * through the sweeper — because the rule has its own tests where it lives. A
 * check plants two directories, one whose owner is gone and one whose owner is
 * this very process, and only the first may be taken.
 */
describe('scratch left by a run that was killed', () => {
  async function reapedPid(): Promise<number> {
    const child = spawnUnderTest(['/bin/true'], { stdout: 'ignore', stderr: 'ignore' });
    await child.exited;
    return child.pid;
  }

  async function plant(pid: number): Promise<string> {
    /* The sweep reads the account's one scratch root, so a run's leftovers are planted there. */
    const directory = await tempRoot.under(
      await takeRunScratchRoot({}),
      'devkit-local-check-',
    );
    await writeRunScratchOwner(directory, {
      pid,
      prefix: 'devkit-local-check',
      startedAt: new Date().toISOString(),
    });
    await writeFile(path.join(directory, 'weight'), 'x'.repeat(4096));
    return directory;
  }

  test('the next local check takes a dead run’s tree and leaves a live one', async () => {
    const fixture = await createLoopbackDeployFixture();
    const dead = await plant(await reapedPid());
    const live = await plant(process.pid);

    /*
     * Any check will do: the sweep runs before the first byte of work, so the
     * cheapest failure available proves it as well as a green run would — and
     * proves it for the failing path, which is the one that leaves debris.
     */
    await runLocalReleaseCheck({
      project: boundReleaseProject({
        ...fixture.config.project,
        componentCommands: {
          gates: {
            gate: {
              executable: 'bun',
              args: ['-e', 'process.exit(1)'],
              phase: 'validate',
              dependsOn: [],
            },
          },
          builds: {},
        },
      }),
      projectRoot: fixture.projectRoot,
    }).catch(() => undefined);

    expect(await stat(dead).catch(() => null)).toBeNull();
    /* The denominator: a run still working keeps its tree, however this ends. */
    expect(await stat(live).catch(() => null)).not.toBeNull();
  }, 120_000);
});
