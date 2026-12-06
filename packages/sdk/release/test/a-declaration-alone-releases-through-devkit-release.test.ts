import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { InstalledReleaseRefusal } from '../../src/installed-release-refusal.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { assertReleaseConfigurationCommitted } from '../src/release/configuration-commit.ts';
import {
  assertReleaseRunnerDevkit,
  runDevkitRelease,
} from '../src/runner/release-runner-bin.ts';
import {
  boundReleaseRunnerProgram,
  type ReleaseRunnerSource,
  releaseRunnerProgram,
} from '../src/runner/release-runner-program.ts';
import { hostedRunnerDigest } from '../src/transports/gate-evidence.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

/** A project that keeps `scripts/release/declaration.ts`, with stitchdevkit installed where `install` says. */
async function project(input: {
  install?: 'root' | 'release' | 'none';
  declaration?: string;
  stitchdevkit?: 'this' | { version: string };
}): Promise<{ root: string; declaration: string }> {
  const root = await tempRoot('devkit-release-declaration-');
  const release = path.join(root, 'scripts/release');
  await mkdir(release, { recursive: true });
  const declaration = path.join(release, 'declaration.ts');
  await writeFile(declaration, input.declaration ?? 'export const marker = 1;\n');
  const install = input.install ?? 'root';
  if (install !== 'none') {
    const modules = path.join(install === 'root' ? root : release, 'node_modules');
    await mkdir(modules, { recursive: true });
    const target = path.join(modules, 'stitchdevkit');
    const stitchdevkit = input.stitchdevkit ?? 'this';
    if (stitchdevkit === 'this') await symlink(devkitPackageRoot, target, 'dir');
    else {
      await mkdir(target);
      await writeFile(
        path.join(target, 'package.json'),
        JSON.stringify({ name: 'stitchdevkit', version: stitchdevkit.version }),
      );
    }
  }
  return { root, declaration };
}

function source(
  root: string,
  identityFiles: string[],
  generated: boolean,
): ReleaseRunnerSource {
  const runnerEntrypoint = path.join(root, 'scripts/release/runner.ts');
  return {
    project: { candidate: { ttlSeconds: 60, identityFiles } },
    projectRoot: root,
    runnerEntrypoint,
    ...(generated
      ? {
          generatedRunner: {
            declaration: path.join(root, 'scripts/release/declaration.ts'),
            program: CLI,
          },
        }
      : {}),
  };
}

describe('the runner generated from the declaration', () => {
  test('takes the canonical runner path, imports the declaration beside it, and is a function of the paths', () => {
    const root = '/workspace/app';
    const program = releaseRunnerProgram(source(root, ['bun.lock'], true));
    const entry = path.join(root, 'scripts/release/runner.ts');
    expect(program.entrypoint).toBe(entry);
    expect(program.graphRoot).toBe(path.join(root, 'scripts/release/declaration.ts'));
    expect(program.invocation).toEqual([CLI]);
    const text = program.files?.[entry] ?? '';
    expect(text).toContain('import * as declaration from "./declaration.ts";');
    expect(text).toContain('projectRoot: path.resolve(import.meta.dir, "../..")');
    expect(text).toContain("from 'stitchdevkit/release'");
    expect(releaseRunnerProgram(source(root, ['bun.lock'], true)).files).toEqual(
      program.files ?? {},
    );
    /* The positive control: a runner file is built and run as itself. */
    expect(releaseRunnerProgram(source(root, ['bun.lock'], false))).toEqual({
      entrypoint: entry,
      graphRoot: entry,
      invocation: [entry],
    });
  });
});

describe('release-runner-lock-unbound', () => {
  for (const generated of [false, true]) {
    const mode = generated ? 'a generated runner' : 'a runner file';
    test(`${mode} refuses to build from an installation whose lock the identity leaves out`, async () => {
      const atRoot = await project({ install: 'root' });
      await writeFile(path.join(atRoot.root, 'scripts/release/runner.ts'), '// own\n');
      await expect(
        boundReleaseRunnerProgram(source(atRoot.root, ['.devkit/gate.json'], generated)),
      ).rejects.toThrow(
        'release-runner-lock-unbound: the release runner takes stitchdevkit from ./node_modules, installed by bun.lock',
      );
      await boundReleaseRunnerProgram(source(atRoot.root, ['bun.lock'], generated));

      const inRelease = await project({ install: 'release' });
      await expect(
        boundReleaseRunnerProgram(source(inRelease.root, ['bun.lock'], generated)),
      ).rejects.toThrow('add scripts/release/bun.lock to candidate.identityFiles');
      await boundReleaseRunnerProgram(
        source(inRelease.root, ['bun.lock', 'scripts/release/bun.lock'], generated),
      );
      /* A directory the identity names holds the lock under it. */
      await boundReleaseRunnerProgram(
        source(inRelease.root, ['scripts/release'], generated),
      );
      /* A workspace member installs from the workspace's lock: the nearest lock up binds it. */
      await writeFile(path.join(inRelease.root, 'bun.lock'), 'lock\n');
      await boundReleaseRunnerProgram(source(inRelease.root, ['bun.lock'], generated));
      await writeFile(path.join(inRelease.root, 'scripts/release/bun.lock'), 'lock\n');
      await expect(
        boundReleaseRunnerProgram(source(inRelease.root, ['bun.lock'], generated)),
      ).rejects.toThrow('add scripts/release/bun.lock to candidate.identityFiles');
      /* DevKit from outside the project is no lock of this project's. */
      const outside = await project({ install: 'none' });
      await boundReleaseRunnerProgram(
        source(outside.root, ['.devkit/gate.json'], generated),
      );
    });
  }
});

describe('release-runner-devkit-mismatch', () => {
  const pinned = async () => ({ version: devkitVersion() });

  test('the DevKit the declaration imports is this one, at the version the project pins', async () => {
    const same = await project({ install: 'release' });
    await assertReleaseRunnerDevkit({
      projectRoot: same.root,
      declaration: same.declaration,
      verify: pinned,
    });

    const other = await project({ install: 'root', stitchdevkit: { version: '0.0.1' } });
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: other.root,
        declaration: other.declaration,
        verify: pinned,
      }),
    ).rejects.toThrow(
      `release-runner-devkit-mismatch: the declaration imports stitchdevkit 0.0.1 from ${path.join(other.root, 'node_modules/stitchdevkit')}`,
    );

    const none = await project({ install: 'none' });
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: none.root,
        declaration: none.declaration,
        packageRoot: path.join(none.root, 'scripts'),
        verify: pinned,
      }),
    ).rejects.toThrow(
      'release-runner-devkit-mismatch: scripts/release/declaration.ts resolves no stitchdevkit',
    );
  });

  test('an installation that is not the pin, or cannot be held to it, is refused with the cause', async () => {
    const { root, declaration } = await project({ install: 'root' });
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: root,
        declaration,
        verify: async () => ({ version: '0.0.1' }),
      }),
    ).rejects.toThrow(
      `release-runner-devkit-mismatch: the project pins stitchdevkit 0.0.1, and the installed one that runs is ${devkitVersion()}`,
    );
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: root,
        declaration,
        verify: async () => {
          throw new InstalledReleaseRefusal('receipt-layout', 'no receipt');
        },
      }),
    ).rejects.toThrow("cannot be held to the project's pin (receipt-layout: no receipt)");
    /* The real verification: a project with no receipt and no exact pin is not held to anything. */
    await expect(
      assertReleaseRunnerDevkit({ projectRoot: root, declaration }),
    ).rejects.toThrow('release-runner-devkit-mismatch');
  });
});

describe('devkit-release', () => {
  test('finds the declaration from a subdirectory and runs the release commands from it', async () => {
    const { root } = await project({ install: 'root' });
    await mkdir(path.join(root, 'docs'));
    const lines: string[] = [];
    await runDevkitRelease({
      cwd: path.join(root, 'docs'),
      args: ['--help'],
      program: CLI,
      write: (line) => lines.push(line),
      devkit: { verify: async () => ({ version: devkitVersion() }) },
    });
    expect(lines.join('\n')).toContain('Usage: devkit-release <command> [options]');
  });

  test('resolves scripts/releases/declaration.ts and stops on an invalid stitchdevkit.releaseModule', async () => {
    const plural = await tempRoot('devkit-release-plural-');
    await mkdir(path.join(plural, 'scripts/releases'), { recursive: true });
    await writeFile(
      path.join(plural, 'scripts/releases/declaration.ts'),
      'export const marker = 1;\n',
    );
    await mkdir(path.join(plural, 'node_modules'), { recursive: true });
    await symlink(
      devkitPackageRoot,
      path.join(plural, 'node_modules/stitchdevkit'),
      'dir',
    );
    const lines: string[] = [];
    await runDevkitRelease({
      cwd: plural,
      args: ['--help'],
      program: CLI,
      write: (line) => lines.push(line),
      devkit: { verify: async () => ({ version: devkitVersion() }) },
    });
    expect(lines.join('\n')).toContain('Usage: devkit-release <command> [options]');

    // A parent directory with a valid declaration must NOT mask an invalid stitchdevkit.releaseModule in a child package.
    const child = path.join(plural, 'child-app');
    await mkdir(child, { recursive: true });
    await writeFile(
      path.join(child, 'package.json'),
      JSON.stringify({
        name: 'child-app',
        stitchdevkit: { releaseModule: '../escape.ts' },
      }),
    );
    await expect(
      runDevkitRelease({
        cwd: child,
        args: ['check'],
        program: CLI,
        devkit: { verify: async () => ({ version: devkitVersion() }) },
      }),
    ).rejects.toThrow('release-declaration-missing');
  });

  test('refuses a project with its own runner file, and a declaration that names one', async () => {
    const owned = await project({ install: 'root' });
    await writeFile(path.join(owned.root, 'scripts/release/runner.ts'), '// own\n');
    const devkit = { verify: async () => ({ version: devkitVersion() }) };
    await expect(
      runDevkitRelease({ cwd: owned.root, args: ['check'], program: CLI, devkit }),
    ).rejects.toThrow(
      'release-runner-file-present: scripts/release/runner.ts is the release runner of this project',
    );
    const configured = await project({
      install: 'root',
      declaration: 'export const releaseDeployConfig = { runnerEntrypoint: "x" };\n',
    });
    await expect(
      runDevkitRelease({ cwd: configured.root, args: ['check'], program: CLI, devkit }),
    ).rejects.toThrow('release-runner-deploy-config-exported');
  });

  test('the installed bin answers a refusal with one line and exit 1, before any command', async () => {
    const { root } = await project({ install: 'root' });
    const result = await runProcess([process.execPath, CLI, 'check'], root);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toStartWith('error: release-runner-devkit-mismatch: ');
    const bare = await tempRoot('devkit-release-nothing-');
    const missing = await runProcess([process.execPath, CLI, 'check'], bare);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('error: release-declaration-missing: ');
  });
});

/*
 * The generated runner is in no commit: the comparison with the commit judges the declaration and
 * what it imports, and a declaration edited after the commit refuses the deploy as a runner file did.
 */
describe('the commit a generated runner is compared with', () => {
  async function committed() {
    const { root } = await project({
      install: 'root',
      declaration: "import { id } from './identity.ts';\nexport const marker = id;\n",
    });
    await writeFile(
      path.join(root, 'scripts/release/identity.ts'),
      "export const id = 'app';\n",
    );
    await writeFile(path.join(root, 'bun.lock'), 'lock\n');
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
    await git(root, 'init', '--quiet', '-b', 'main');
    await git(root, 'config', 'user.email', 'release@example.invalid');
    await git(root, 'config', 'user.name', 'Release');
    await git(root, 'add', '--all');
    await git(root, 'commit', '--quiet', '-m', 'released');
    return root;
  }

  test('a clean tree passes with one digest, and an edited declaration or import is refused by name', async () => {
    const root = await committed();
    const runner = source(root, ['bun.lock'], true);
    const sha = await git(root, 'rev-parse', 'HEAD');
    const first = await assertReleaseConfigurationCommitted({ runner, sha });
    expect(first.runnerSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      (await assertReleaseConfigurationCommitted({ runner, sha })).runnerSha256,
    ).toBe(first.runnerSha256 ?? '-');
    await writeFile(
      path.join(root, 'scripts/release/identity.ts'),
      "export const id = 'next';\n",
    );
    await expect(assertReleaseConfigurationCommitted({ runner })).rejects.toThrow(
      'deploy-configuration-uncommitted: scripts/release/identity.ts differs from',
    );
    await writeFile(
      path.join(root, 'scripts/release/identity.ts'),
      "export const id = 'app';\n",
    );
    /* A hosted gate attests the runner the release ships, generated from the declaration, not the bin that ran it. */
    const program = await boundReleaseRunnerProgram(runner);
    expect(await hostedRunnerDigest(program)).toBe(first.runnerSha256 ?? '-');
    expect(
      await hostedRunnerDigest(
        releaseRunnerProgram({
          ...runner,
          runnerEntrypoint: CLI,
          generatedRunner: undefined,
        }),
      ),
    ).not.toBe(first.runnerSha256 ?? '-');
    await writeFile(
      path.join(root, 'scripts/release/declaration.ts'),
      "import { id } from './identity.ts';\nexport const marker = id + '!';\n",
    );
    await expect(assertReleaseConfigurationCommitted({ runner })).rejects.toThrow(
      'deploy-configuration-uncommitted: scripts/release/declaration.ts differs from',
    );
  }, 300_000);
});
