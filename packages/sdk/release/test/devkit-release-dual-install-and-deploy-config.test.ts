import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { TerminalCommandSignal } from '../../src/terminal-command.ts';
import { releaseDeployConfigOf } from '../src/release/project-command.ts';
import { withReleaseProfileContext } from '../src/runner/release-profile.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';
import {
  DEVKIT_RELEASE_DELEGATED_ENVIRONMENT,
  isCanonicalGeneratedReleaseDeployConfig,
  tryDelegateDualInstalledDevkitRelease,
} from '../src/runner/release-runner-delegation.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');

async function writeProjectWithDeployConfig(input: { runnerEntrypointExpr: string }) {
  const root = await tempRoot('devkit-release-deploy-cfg-');
  const releaseDir = path.join(root, 'scripts/release');
  await mkdir(releaseDir, { recursive: true });
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'deploy-cfg-demo', private: true }, null, 2),
  );
  const declarationPath = path.join(releaseDir, 'project-config.ts');
  await writeFile(
    declarationPath,
    [
      "import path from 'node:path';",
      `import { defineManagedApplicationRelease, defineReleaseDeployConfig } from ${JSON.stringify(RELEASE_INDEX)};`,
      'const projectRoot = path.resolve(import.meta.dir, "../..");',
      'const managed = defineManagedApplicationRelease({',
      '  application: {',
      '    id: "deploy-cfg-demo",',
      '    entrypoint: "dist/index.js",',
      '    inputs: ["src/**"],',
      '    outputs: ["dist"],',
      '    scripts: { check: "check", test: "test", build: "build" },',
      '    resourceBudget: { memoryMb: 256, cpuPercent: 100 },',
      '    runtime: { mode: "pm2", runtimeRoot: "/srv/demo", environmentFile: "/etc/demo.env" },',
      '  },',
      '  project: {',
      '    branch: "main",',
      '    sshHost: "prod.example.invalid",',
      '    githubWorkflow: "deploy.yml",',
      '    repositoryRoot: "/srv/demo/repo.git",',
      '    stateDirectories: ["logs", "runtime"],',
      '    runtimeErrorSignals: { errorLog: [], combinedLog: ["\\\\bReferenceError\\\\b"] },',
      '  },',
      '  readiness: { verify: async () => undefined },',
      '});',
      'export const releaseDeployConfig = defineReleaseDeployConfig({',
      '  project: managed.project,',
      '  projectRoot,',
      '  artifactRoot: path.join(projectRoot, ".release-artifacts"),',
      `  runnerEntrypoint: ${input.runnerEntrypointExpr},`,
      '  componentGraph: managed.componentGraph,',
      '  transport: { default: "direct" },',
      '});',
      '',
    ].join('\n'),
  );
  return { root, declarationPath };
}

describe('devkit-release canonical releaseDeployConfig and dual-install delegation', () => {
  test('accepts canonical releaseDeployConfig without runner.ts and refuses non-canonical runnerEntrypoint', async () => {
    const version = devkitVersion();
    const canonical = await writeProjectWithDeployConfig({
      runnerEntrypointExpr: 'path.join(import.meta.dir, "runner.ts")',
    });
    const output: string[] = [];
    await runDevkitRelease({
      cwd: canonical.root,
      args: ['explain'],
      program: '/usr/local/bin/devkit-release',
      write: (line) => output.push(line),
      devkit: {
        packageRoot: devkitPackageRoot,
        version,
        verify: async () => ({ version }),
      },
    });
    expect(
      await isCanonicalGeneratedReleaseDeployConfig(
        {
          runnerEntrypoint: path.join(
            path.dirname(canonical.declarationPath),
            'runner.ts',
          ),
          projectRoot: canonical.root,
        },
        canonical.declarationPath,
        canonical.root,
      ),
    ).toBe(true);

    // Non-canonical runnerEntrypoint must still fail closed with release-runner-deploy-config-exported
    const custom = await writeProjectWithDeployConfig({
      runnerEntrypointExpr: 'path.join(import.meta.dir, "custom-runner.ts")',
    });
    await expect(
      runDevkitRelease({
        cwd: custom.root,
        args: ['explain'],
        program: '/usr/local/bin/devkit-release',
        devkit: {
          packageRoot: devkitPackageRoot,
          version,
          verify: async () => ({ version }),
        },
      }),
    ).rejects.toThrow(/release-runner-deploy-config-exported/);

    // Explicit runner or artifactRoot overrides still throw in releaseDeployConfigOf
    const loaded = await loadOnDemand(() => import(canonical.declarationPath));
    expect(() =>
      releaseDeployConfigOf(loaded, canonical.root, {
        runner: 'scripts/release/other.ts',
      }),
    ).toThrow(/cannot be combined with runner or artifactRoot overrides/);
  });

  test('delegates verified same-version dual npm stitchdevkit install and refuses orphan, mismatch, origin-suite, and loop', async () => {
    const root = await tempRoot('devkit-release-dual-');
    const releaseDir = path.join(root, 'scripts/release');
    const nestedDevkit = path.join(releaseDir, 'node_modules/stitchdevkit');
    const nestedBin = path.join(nestedDevkit, 'bin/devkit-release.ts');
    await mkdir(path.dirname(nestedBin), { recursive: true });
    await writeFile(nestedBin, '#!/usr/bin/env bun\nconsole.log("delegated");\n');
    await chmod(nestedBin, 0o755);

    const version = devkitVersion();
    await writeFile(
      path.join(nestedDevkit, 'package.json'),
      JSON.stringify({
        name: 'stitchdevkit',
        version,
        bin: { 'devkit-release': './bin/devkit-release.ts' },
      }),
    );
    const declaration = path.join(releaseDir, 'project.ts');
    await writeFile(declaration, 'export {};\n');

    const realNestedDevkit = await realpath(nestedDevkit);
    const realNestedBin = await realpath(nestedBin);

    // Positive control: verified npm installedPaths delegates cleanly with DEVKIT_RELEASE_DELEGATED=1
    let capturedArgv: readonly string[] = [];
    let capturedEnv: unknown;
    const delegated = await tryDelegateDualInstalledDevkitRelease({
      cwd: root,
      projectRoot: root,
      declaration,
      args: ['explain', '--profile', 'stage'],
      packageRoot: devkitPackageRoot,
      version,
      env: {},
      verify: async () => ({
        source: 'npm',
        version,
        installedPaths: [realNestedDevkit],
      }),
      execute: async (command) => {
        capturedArgv = command.argv;
        capturedEnv = command.environment;
        return 0;
      },
    });
    expect(delegated).toEqual({ delegated: true, exitCode: 0 });
    expect(capturedArgv).toEqual([
      process.execPath,
      '--no-env-file',
      realNestedBin,
      'explain',
      '--profile',
      'stage',
    ]);
    const delegatedFlag =
      typeof capturedEnv === 'object' &&
      capturedEnv !== null &&
      'declared' in capturedEnv &&
      typeof capturedEnv.declared === 'object' &&
      capturedEnv.declared !== null &&
      DEVKIT_RELEASE_DELEGATED_ENVIRONMENT in capturedEnv.declared
        ? Reflect.get(capturedEnv.declared, DEVKIT_RELEASE_DELEGATED_ENVIRONMENT)
        : undefined;
    expect(delegatedFlag).toBe('1');

    // Signal propagation returns 128 + signal
    const signalled = await tryDelegateDualInstalledDevkitRelease({
      cwd: root,
      projectRoot: root,
      declaration,
      args: ['check'],
      packageRoot: devkitPackageRoot,
      version,
      env: {},
      verify: async () => ({
        source: 'npm',
        version,
        installedPaths: [realNestedDevkit],
      }),
      execute: async () => {
        throw new TerminalCommandSignal('SIGTERM');
      },
    });
    expect(signalled).toEqual({ delegated: true, exitCode: 143 });

    // Negative control 1: loop guard DEVKIT_RELEASE_DELEGATED=1 refuses delegation
    expect(
      await tryDelegateDualInstalledDevkitRelease({
        cwd: root,
        projectRoot: root,
        declaration,
        args: ['explain'],
        packageRoot: devkitPackageRoot,
        version,
        env: { [DEVKIT_RELEASE_DELEGATED_ENVIRONMENT]: '1' },
        verify: async () => ({
          source: 'npm',
          version,
          installedPaths: [realNestedDevkit],
        }),
      }),
    ).toEqual({ delegated: false });

    // Negative control 2: orphan node_modules not in installedPaths refuses delegation
    expect(
      await tryDelegateDualInstalledDevkitRelease({
        cwd: root,
        projectRoot: root,
        declaration,
        args: ['explain'],
        packageRoot: devkitPackageRoot,
        version,
        env: {},
        verify: async () => ({
          source: 'npm',
          version,
          installedPaths: [path.join(root, 'node_modules/stitchdevkit')],
        }),
      }),
    ).toEqual({ delegated: false });

    // Negative control 3: origin-suite (non-npm) refuses delegation
    expect(
      await tryDelegateDualInstalledDevkitRelease({
        cwd: root,
        projectRoot: root,
        declaration,
        args: ['explain'],
        packageRoot: devkitPackageRoot,
        version,
        env: {},
        verify: async () => ({
          source: 'origin-suite',
          version,
          installedPaths: [realNestedDevkit],
        }),
      }),
    ).toEqual({ delegated: false });

    // Negative control 4: version mismatch refuses delegation
    const mismatchVersion = '0.0.1-mismatch';
    await writeFile(
      path.join(nestedDevkit, 'package.json'),
      JSON.stringify({
        name: 'stitchdevkit',
        version: mismatchVersion,
        bin: { 'devkit-release': './bin/devkit-release.ts' },
      }),
    );
    expect(await readFile(path.join(nestedDevkit, 'package.json'), 'utf8')).toContain(
      mismatchVersion,
    );
    expect(
      await tryDelegateDualInstalledDevkitRelease({
        cwd: root,
        projectRoot: root,
        declaration,
        args: ['explain'],
        packageRoot: devkitPackageRoot,
        version,
        env: {},
        verify: async () => ({
          source: 'npm',
          version,
          installedPaths: [realNestedDevkit],
        }),
      }),
    ).toEqual({ delegated: false });

    // --profile=... and --env=... forms are recognized and never duplicated under active ReleaseProfileContext
    await writeFile(
      path.join(nestedDevkit, 'package.json'),
      JSON.stringify({
        name: 'stitchdevkit',
        version,
        bin: { 'devkit-release': './bin/devkit-release.ts' },
      }),
    );
    const equalsCaptured: string[][] = [];
    const equalsDelegated = await withReleaseProfileContext(
      { profilePath: '/tmp/outer-profile.json', envName: 'outer' },
      () =>
        tryDelegateDualInstalledDevkitRelease({
          cwd: root,
          projectRoot: root,
          declaration,
          args: ['explain', '--profile=/tmp/explicit.json', '--env=prod'],
          packageRoot: devkitPackageRoot,
          version,
          env: {},
          verify: async () => ({
            source: 'npm',
            version,
            installedPaths: [realNestedDevkit],
          }),
          execute: async ({ argv }) => {
            equalsCaptured.push([...argv]);
            return 0;
          },
        }),
    );
    expect(equalsDelegated).toEqual({ delegated: true, exitCode: 0 });
    expect(equalsCaptured[0]?.slice(3)).toEqual([
      'explain',
      '--profile=/tmp/explicit.json',
      '--env=prod',
    ]);
  });
});
