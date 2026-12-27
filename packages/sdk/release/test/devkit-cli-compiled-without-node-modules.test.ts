import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { suggestNextCommand } from '../src/cli/errors.ts';
import {
  assertReleaseRunnerDevkit,
  ReleaseRunnerRefusal,
} from '../src/runner/release-runner-bin.ts';
import { tryDelegateDualInstalledDevkitRelease } from '../src/runner/release-runner-delegation.ts';
import { buildCompiledDevkitBinary } from './fixtures/compiled-devkit.ts';

const tempRoot = temporaryRoots();

async function createUninstalledReleaseProject(): Promise<{
  projectRoot: string;
  declaration: string;
}> {
  const root = await realpath(await tempRoot('devkit-no-node-modules-'));
  const projectRoot = path.join(root, 'sample-app');
  const declaration = path.join(projectRoot, 'scripts/releases/prepare-config.ts');
  await mkdir(path.dirname(declaration), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-app',
        private: true,
        type: 'module',
        stitchdevkit: {
          releaseModule: 'scripts/releases/prepare-config.ts',
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    declaration,
    "import { defineReleaseProject } from 'stitchdevkit/release';\nexport const managedApplicationRelease = { project: defineReleaseProject };\n",
  );
  return { projectRoot, declaration };
}

describe('standalone compiled devkit without project node_modules', () => {
  test('virtual /$bunfs package root never crashes realpath and refuses with release-project-install-required', async () => {
    const { projectRoot, declaration } = await createUninstalledReleaseProject();
    const delegated = await tryDelegateDualInstalledDevkitRelease({
      cwd: projectRoot,
      projectRoot,
      declaration,
      args: ['releases', '--json'],
      packageRoot: '/$bunfs/root',
    });
    expect(delegated).toEqual({ delegated: false });

    let caught: unknown;
    try {
      await assertReleaseRunnerDevkit({
        projectRoot,
        declaration,
        packageRoot: '/$bunfs/root',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReleaseRunnerRefusal);
    if (caught instanceof ReleaseRunnerRefusal) {
      expect(caught.code).toBe('release-project-install-required');
      expect(caught.message).toContain('bun install');
      expect(caught.message).not.toContain('realpath');
      expect(suggestNextCommand('releases', caught)).toBe('bun install');
    }
  });

  test('compiled standalone binary serves --help offline for every release command and refuses releases --json cleanly without node_modules', async () => {
    const root = await realpath(await tempRoot('devkit-compiled-no-nm-'));
    const binDir = path.join(root, 'bin');
    await mkdir(binDir, { recursive: true });
    const devkitBin = path.join(binDir, 'devkit');
    await buildCompiledDevkitBinary(devkitBin);

    const { projectRoot } = await createUninstalledReleaseProject();
    const helpCases: ReadonlyArray<{ args: string[]; expectedUsage: string }> = [
      { args: ['releases', '--help'], expectedUsage: 'Usage: devkit releases [options]' },
      { args: ['deploy', '--help'], expectedUsage: 'Usage:' },
      { args: ['explain', '--help'], expectedUsage: 'Usage: explain [options]' },
      { args: ['check', '--help'], expectedUsage: 'Usage: check' },
      {
        args: ['rollback', '--help'],
        expectedUsage: 'Usage: devkit rollback [sha] [options]',
      },
      {
        args: ['launch-diff', '--help'],
        expectedUsage: 'Usage: devkit release launch-diff [options] [-e <env>]',
      },
      {
        args: ['release', '--help'],
        expectedUsage: 'Usage: devkit release <command> [options]',
      },
      { args: ['setup', '--help'], expectedUsage: 'Usage: devkit setup [options]' },
      {
        args: ['bind', '--help'],
        expectedUsage: 'Usage: devkit bind <environment> --node <ssh-alias> [--json]',
      },
    ];

    for (const helpCase of helpCases) {
      const result = await runProcess([devkitBin, ...helpCase.args], projectRoot, {
        environmentWith: { CI: '1' },
      });
      expect(result.exitCode, `${helpCase.args.join(' ')}: ${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(helpCase.expectedUsage);
      expect(result.stderr).toBe('');
    }

    for (const argv of [['releases', '--json'], ['releases'], ['check']]) {
      const result = await runProcess([devkitBin, ...argv], projectRoot, {
        environmentWith: { CI: '1' },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('error: release-project-install-required:');
      expect(result.stderr).toContain('Next: bun install');
      expect(result.stderr).not.toContain('$bunfs');
      expect(result.stderr).not.toContain('realpath');
    }
  }, 240_000);

  test('the compiled program answers the same when it also writes its steps', async () => {
    const root = await realpath(await tempRoot('devkit-compiled-steps-'));
    const devkitBin = path.join(root, 'devkit');
    await buildCompiledDevkitBinary(devkitBin);
    const environment = {
      HOME: root,
      PATH: '/usr/local/bin:/usr/bin:/bin',
      DEVKIT_NODE_ROOT: root,
    };
    /* A step module that needs a package of a project loads from the sources and fails only here. */
    for (const args of [
      ['status', '--brief', '--json'],
      ['quality', 'check'],
      ['run', '--label', 'no-command'],
    ]) {
      const steps = path.join(root, `${args[0]}.jsonl`);
      const plain = await runProcess([devkitBin, ...args], root, {
        environment,
        exact: true,
      });
      const observed = await runProcess([devkitBin, ...args], root, {
        environment: { ...environment, STITCHKIT_STEPS: steps },
        exact: true,
      });
      expect(observed, args.join(' ')).toEqual(plain);
      expect((await readFile(steps, 'utf8')).trimEnd().split('\n')).toHaveLength(2);
    }
  }, 240_000);
});
