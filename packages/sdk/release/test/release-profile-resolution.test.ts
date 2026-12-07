import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import {
  extractReleaseProfileArgs,
  getActiveReleaseProfileContext,
  loadReleaseProfile,
  ReleaseProfileError,
  resolveReleaseProfilePath,
  withReleaseProfileContext,
} from '../src/runner/release-profile.ts';
import {
  ReleaseRunnerRefusal,
  runDevkitRelease,
} from '../src/runner/release-runner-bin.ts';
import { generatedRunnerSource } from '../src/runner/release-runner-program.ts';
import { withRunnerNodeRunPlace } from '../src/runner/runner-run-place.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

async function writeJson(file: string, data: Record<string, unknown>) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

describe('release deploy profile resolution and devkit-release integration', () => {
  test('resolves profiles in priority order, supports custom schemas and remote nodes without ~/.config', async () => {
    const root = await tempRoot('release-profile-priority-');
    const etcRoot = path.join(root, 'etc');
    const homeDir = path.join(root, 'home');
    const explicitFile = path.join(root, 'explicit.json');
    const envFile = path.join(root, 'from-env.json');
    await writeJson(explicitFile, {
      sshHost: 'explicit.example.invalid',
      runtimeRoot: '/srv/e',
    });
    await writeJson(envFile, { sshHost: 'env.example.invalid', runtimeRoot: '/srv/env' });
    await writeJson(path.join(etcRoot, 'demo-app/releases/prod.json'), {
      sshHost: 'etc-prod.example.invalid',
      runtimeRoot: '/srv/etc-prod',
    });
    await writeJson(path.join(etcRoot, 'demo-app/releases/staging.json'), {
      sshHost: 'etc-staging.example.invalid',
      runtimeRoot: '/srv/etc-staging',
    });
    await writeJson(path.join(homeDir, '.config/demo-app/releases/prod.json'), {
      sshHost: 'home-prod.example.invalid',
      runtimeRoot: '/srv/home-prod',
    });

    const fromCtx = await withReleaseProfileContext(
      { profilePath: explicitFile, envName: 'staging' },
      () =>
        loadReleaseProfile({
          id: 'demo-app',
          env: { DEMO_APP_RELEASE_PROFILE: envFile, DEVKIT_RELEASE_ENV: 'prod' },
          etcRoot,
          homeDir,
        }),
    );
    expect(fromCtx.sshHost).toBe('explicit.example.invalid');
    expect(getActiveReleaseProfileContext()).toBeNull();
    expect(
      (
        await loadReleaseProfile({
          id: 'demo-app',
          env: { DEMO_APP_RELEASE_PROFILE: envFile },
          etcRoot,
          homeDir,
        })
      ).sshHost,
    ).toBe('env.example.invalid');
    expect(
      (await loadReleaseProfile({ id: 'demo-app', env: {}, etcRoot, homeDir })).sshHost,
    ).toBe('etc-prod.example.invalid');
    expect(
      (
        await loadReleaseProfile({
          id: 'demo-app',
          env: { DEVKIT_RELEASE_ENV: 'staging' },
          etcRoot,
          homeDir: null,
        })
      ).sshHost,
    ).toBe('etc-staging.example.invalid');
    expect(
      (
        await loadReleaseProfile({
          id: 'demo-app',
          env: {},
          etcRoot: path.join(root, 'etc-empty'),
          homeDir,
        })
      ).sshHost,
    ).toBe('home-prod.example.invalid');

    const customFile = path.join(root, 'custom.json');
    await writeJson(customFile, {
      sshHost: 'custom.example.invalid',
      runtimeRoot: '/srv/custom',
      cdnOrigin: 'https://cdn.example.invalid',
    });
    const CustomSchema = z.strictObject({
      sshHost: z.string().min(1),
      runtimeRoot: z.string().startsWith('/'),
      cdnOrigin: z.url(),
    });
    expect(
      (
        await loadReleaseProfile({
          id: 'demo-app',
          profilePath: customFile,
          schema: CustomSchema,
        })
      ).cdnOrigin,
    ).toBe('https://cdn.example.invalid');
  });

  test('fails closed on missing paths, corrupt JSON, schema errors, symlinks, directories and traversal slugs', async () => {
    const root = await tempRoot('release-profile-neg-');
    const etcRoot = path.join(root, 'etc');
    const homeDir = path.join(root, 'home');
    let missingError: unknown;
    try {
      await resolveReleaseProfilePath({ id: 'missing-app', env: {}, etcRoot, homeDir });
    } catch (error) {
      missingError = error;
    }
    expect(missingError).toBeInstanceOf(ReleaseProfileError);
    const msg = missingError instanceof Error ? missingError.message : '';
    const etcIdx = msg.indexOf(path.join(etcRoot, 'missing-app/releases/prod.json'));
    const homeIdx = msg.indexOf(
      path.join(homeDir, '.config/missing-app/releases/prod.json'),
    );
    expect(etcIdx).toBeGreaterThan(-1);
    expect(homeIdx).toBeGreaterThan(etcIdx);

    await writeJson(path.join(etcRoot, 'missing-app/releases/prod.json'), {
      sshHost: 'prod.example.invalid',
      runtimeRoot: '/srv/prod',
    });
    await expect(
      loadReleaseProfile({
        id: 'missing-app',
        profilePath: absentPath(root, 'typo.json'),
        etcRoot,
        homeDir,
      }),
    ).rejects.toThrow('release-profile-missing');

    const badJson = path.join(root, 'bad.json');
    await writeFile(badJson, '{not-json');
    await expect(
      loadReleaseProfile({ id: 'demo', profilePath: badJson }),
    ).rejects.toThrow(
      `release-profile-invalid-json: release deploy profile at ${badJson}`,
    );

    const badSchema = path.join(root, 'bad-schema.json');
    await writeJson(badSchema, { sshHost: 'host.example.invalid', runtimeRoot: 'rel' });
    await expect(
      loadReleaseProfile({ id: 'demo', profilePath: badSchema }),
    ).rejects.toThrow('runtimeRoot');

    const realFile = path.join(root, 'real.json');
    const linkFile = path.join(etcRoot, 'link-app/releases/prod.json');
    await writeJson(realFile, {
      sshHost: 'link.example.invalid',
      runtimeRoot: '/srv/link',
    });
    await mkdir(path.dirname(linkFile), { recursive: true });
    await symlink(realFile, linkFile);
    await expect(
      loadReleaseProfile({ id: 'link-app', env: {}, etcRoot, homeDir }),
    ).rejects.toThrow('release-profile-unreadable');
    await expect(loadReleaseProfile({ id: 'demo', profilePath: root })).rejects.toThrow(
      'release-profile-unreadable',
    );
    await expect(
      resolveReleaseProfilePath({ id: '../escape', env: {}, etcRoot, homeDir }),
    ).rejects.toThrow('release-profile-invalid-slug');
    await expect(
      resolveReleaseProfilePath({
        id: 'demo',
        envName: '../prod',
        env: {},
        etcRoot,
        homeDir,
      }),
    ).rejects.toThrow('release-profile-invalid-slug');
  });

  test('devkit-release parses and strips --profile and --env before importing a <=60 LOC declaration', async () => {
    const root = await tempRoot('devkit-release-profile-');
    const releaseDir = path.join(root, 'scripts/release');
    await mkdir(releaseDir, { recursive: true });
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'), 'dir');
    const okScripts = { build: 'true', check: 'true', test: 'true' };
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    await writeJson(path.join(root, 'package.json'), {
      scripts: { ...okScripts, lifecycle: 'true' },
    });
    await writeJson(path.join(root, 'apps/backend/package.json'), { scripts: okScripts });
    await writeJson(path.join(root, 'apps/frontend/package.json'), {
      scripts: okScripts,
    });
    const profileFile = path.join(root, 'staging-profile.json');
    await writeJson(profileFile, {
      sshHost: 'staging-node.example.invalid',
      runtimeRoot: '/srv/shop-staging',
      environmentFile: '/etc/shop/staging.env',
      branch: 'staging',
    });
    const rel = (p: string) => JSON.stringify(path.resolve(import.meta.dir, p));
    const declarationText = [
      `import { defineManagedApplicationRelease } from ${rel('../src/managed-application/managed-application-release.ts')};`,
      `import { bunApiRole, nextAppRole } from ${rel('../src/managed-application/role-presets.ts')};`,
      `import { loadReleaseProfile } from ${rel('../src/runner/release-profile.ts')};`,
      "const profile = await loadReleaseProfile({ id: 'shop' });",
      'export const managedApplicationRelease = defineManagedApplicationRelease({',
      '  application: {',
      "    id: 'shop',",
      "    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },",
      '    resourceBudget: { memoryMb: 512, cpuPercent: 100 },',
      "    runtime: { mode: 'pm2', runtimeRoot: profile.runtimeRoot, environmentFile: profile.environmentFile ?? '/etc/shop/prod.env' },",
      '    roles: [',
      "      bunApiRole({ id: 'backend', dir: 'apps/backend', port: 4001, portEnvironmentName: 'API_PORT' }),",
      "      nextAppRole({ id: 'frontend', dir: 'apps/frontend', port: 3001, portEnvironmentName: 'PORT', dependsOn: ['backend'] }),",
      '    ],',
      '  },',
      '  project: {',
      "    branch: profile.branch ?? 'main',",
      '    sshHost: profile.sshHost,',
      "    stateDirectories: ['data', 'logs', 'runtime'],",
      '    runtimeErrorSignals: { errorLog: [], combinedLog: [\'"level":"error"\'] },',
      "    productReleaseNotApplicable: 'reference test fixture',",
      '  },',
      '});',
    ].join('\n');
    expect(declarationText.split('\n').length).toBeLessThanOrEqual(60);
    const declarationPath = path.join(releaseDir, 'declaration.ts');
    await writeFile(declarationPath, `${declarationText}\n`);

    const lines: string[] = [];
    const devkit = { verify: async () => ({ version: devkitVersion() }) };
    await runDevkitRelease({
      cwd: root,
      args: ['--profile', profileFile, '--env', 'staging', 'adopt'],
      program: CLI,
      write: (l) => lines.push(l),
      devkit,
    });
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      applicationId: 'shop',
      runtimeMode: 'pm2',
    });
    await expect(
      runDevkitRelease({
        cwd: root,
        args: ['--profile', profileFile, '--env', 'staging', 'explain'],
        program: CLI,
        devkit,
      }),
    ).resolves.toBeUndefined();
    expect(getActiveReleaseProfileContext()).toBeNull();
    expect(
      generatedRunnerSource({
        entrypoint: path.join(releaseDir, 'runner.ts'),
        declaration: declarationPath,
        projectRoot: root,
      }),
    ).not.toContain(profileFile);

    const argPath = path.join(root, 'p.json');
    expect(
      extractReleaseProfileArgs([
        `--profile=${argPath}`,
        '--env=staging',
        'explain',
        '--',
        '--profile',
        'literal',
      ]),
    ).toEqual({
      profilePath: argPath,
      envName: 'staging',
      remainingArgs: ['explain', '--', '--profile', 'literal'],
    });
    await expect(
      runDevkitRelease({ cwd: root, args: ['--profile'], program: CLI, devkit }),
    ).rejects.toThrow(ReleaseRunnerRefusal);

    const mod = await withReleaseProfileContext({ profilePath: profileFile }, () =>
      loadOnDemand(() => import(`${declarationPath}?explained=1`)),
    );
    expect(
      JSON.parse(explainReleaseProject(mod.managedApplicationRelease.project)),
    ).toMatchObject({
      sshHost: 'staging-node.example.invalid',
      runtimeRoot: '/srv/shop-staging',
    });
  });

  test('withRunnerNodeRunPlace enters the queue and preserves --profile/--env for both flag orders', async () => {
    const runThroughQueue = async (input: {
      profileContext: { profilePath?: string; envName?: string };
      cliArgv: readonly string[];
      args: readonly string[];
    }): Promise<{ ranInline: number; capturedArgv: readonly string[] }> => {
      let ranInline = 0;
      let capturedArgv: readonly string[] = [];
      await withReleaseProfileContext(input.profileContext, async () => {
        await withRunnerNodeRunPlace({
          projectId: 'shop',
          command: 'deploy',
          args: input.args,
          invocation: [CLI],
          action: async () => {
            ranInline += 1;
          },
          deps: {
            env: {},
            cliArgv: input.cliArgv,
            execPath: '/usr/bin/bun',
            held: () => null,
            withPlace: async (placeInput) => ({
              status: 'done',
              value: await placeInput.granted({
                held: {
                  unit: 'devkit-run-profile.scope',
                  manager: 'system',
                  scratchBytes: null,
                  cpuPercent: 100,
                },
                wrapper: [],
                scope: { unit: 'devkit-run-profile.scope', manager: 'system' },
                memoryMb: 512,
                environment: { declared: {} },
                signal: new AbortController().signal,
              }),
            }),
            execute: async (argv) => {
              capturedArgv = argv;
              return 0;
            },
            report: () => {},
          },
        });
      });
      return { ranInline, capturedArgv };
    };

    const profilePath = '/etc/shop/releases/staging.json';
    const flagBeforeCommand = await runThroughQueue({
      profileContext: { profilePath },
      cliArgv: [
        '/usr/bin/bun',
        '/workspace/node_modules/.bin/devkit-release',
        '--profile',
        profilePath,
        'deploy',
        '--component',
        'backend',
      ],
      args: ['deploy', '--component', 'backend'],
    });
    expect(flagBeforeCommand.ranInline).toBe(0);
    expect(flagBeforeCommand.capturedArgv).toEqual([
      '/usr/bin/bun',
      '--no-env-file',
      CLI,
      '--profile',
      profilePath,
      'deploy',
      '--component',
      'backend',
    ]);

    const flagAfterCommand = await runThroughQueue({
      profileContext: { envName: 'staging' },
      cliArgv: [
        '/usr/bin/bun',
        '/workspace/node_modules/.bin/devkit-release',
        'deploy',
        '--env',
        'staging',
        '--component',
        'backend',
      ],
      args: ['deploy', '--component', 'backend'],
    });
    expect(flagAfterCommand.ranInline).toBe(0);
    expect(flagAfterCommand.capturedArgv).toEqual([
      '/usr/bin/bun',
      '--no-env-file',
      CLI,
      '--env',
      'staging',
      'deploy',
      '--component',
      'backend',
    ]);

    const bothEqualsForm = await runThroughQueue({
      profileContext: { profilePath, envName: 'staging' },
      cliArgv: [
        '/usr/bin/bun',
        '/workspace/node_modules/.bin/devkit-release',
        `--profile=${profilePath}`,
        'deploy',
        '--env=staging',
      ],
      args: ['deploy'],
    });
    expect(bothEqualsForm.ranInline).toBe(0);
    expect(bothEqualsForm.capturedArgv).toEqual([
      '/usr/bin/bun',
      '--no-env-file',
      CLI,
      '--profile',
      profilePath,
      '--env',
      'staging',
      'deploy',
    ]);

    /* Negative control: malformed --profile in an unrelated CLI invocation falls back to direct inline execution. */
    const malformedUnrelated = await runThroughQueue({
      profileContext: { envName: 'staging' },
      cliArgv: ['/usr/bin/bun', 'test', '--profile'],
      args: ['deploy'],
    });
    expect(malformedUnrelated.ranInline).toBe(1);
    expect(malformedUnrelated.capturedArgv).toEqual([]);
  });
});
