import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { operationalChecks } from '../../src/doctor-operational-checks.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import {
  ManagedApplicationRuntimePassportSchema,
  passportMatchesItsSeal,
} from '../src/contract/managed-application-runtime.ts';
import { adoptManagedApplicationRelease } from '../src/managed-application/managed-application-adopt.ts';
import { MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH } from '../src/managed-application/managed-application-runtime-constants.ts';
import { readManagedApplicationRuntimeProjection } from '../src/managed-application/managed-application-runtime-preset.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');

const RUNTIME: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/shop',
  environmentFile: '/etc/shop/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'shop',
  group: 'shop',
};

const PROJECT: BoundManagedApplicationReleaseInput['project'] = {
  branch: 'main',
  sshHost: 'prod.example.invalid',
  repositoryRoot: '/srv/shop/repo.git',
  stateDirectories: ['logs', 'runtime'],
  runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
};

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

describe('per-role application.scripts.build ownership', () => {
  test('refuses unused application.scripts.build when every role declares its own scripts.build', () => {
    expect(() =>
      boundManagedApplicationRelease({
        application: {
          id: 'shop',
          scripts: { check: 'check', test: 'test', build: 'build' },
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: RUNTIME,
          roles: [
            bunApiRole({ id: 'api', dir: 'apps/api' }),
            nextAppRole({ id: 'web', dir: 'apps/web' }),
          ],
        },
        project: PROJECT,
      }),
    ).toThrow(
      'managed application scripts.build is never run when every role declares its own scripts.build; omit application.scripts.build',
    );
  });

  test('refuses omitting application.scripts.build when a role has no scripts.build of its own, and in single-component mode', () => {
    expect(() =>
      boundManagedApplicationRelease({
        application: {
          id: 'shop',
          scripts: { check: 'check', test: 'test' },
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: RUNTIME,
          roles: [
            bunApiRole({ id: 'api', dir: 'apps/api' }),
            {
              id: 'worker',
              entrypoint: 'apps/worker/dist/index.js',
              packageRoot: 'apps/worker',
              inputs: ['apps/worker/**'],
              outputs: ['apps/worker/dist'],
            },
          ],
        },
        project: PROJECT,
      }),
    ).toThrow(
      'role worker omits scripts.build and application.scripts.build is not declared',
    );

    expect(() =>
      boundManagedApplicationRelease({
        application: {
          id: 'shop',
          entrypoint: 'dist/index.js',
          inputs: ['src/**'],
          outputs: ['dist'],
          scripts: { check: 'check', test: 'test' },
          resourceBudget: { memoryMb: 512, cpuPercent: 100 },
          runtime: RUNTIME,
        },
        project: PROJECT,
        readiness: { verify: async () => undefined },
      }),
    ).toThrow(
      'managed application scripts.build is required unless roles declare per-role component boundaries with their own scripts.build',
    );
  });

  test('accepts fallback application.scripts.build when at least one role omits scripts.build, verifying it in that role package', async () => {
    const release = boundManagedApplicationRelease({
      application: {
        id: 'shop',
        scripts: { check: 'check', test: 'test', build: 'build:fallback' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: RUNTIME,
        roles: [
          bunApiRole({
            id: 'api',
            dir: 'apps/api',
            scripts: { build: 'build:api' },
          }),
          {
            id: 'worker',
            entrypoint: 'apps/worker/dist/index.js',
            packageRoot: 'apps/worker',
            inputs: ['apps/worker/**'],
            outputs: ['apps/worker/dist'],
          },
        ],
      },
      project: PROJECT,
    });

    expect(release.project.componentCommands?.builds['api-build']).toMatchObject({
      cwd: 'apps/api',
      args: ['run', 'build:api'],
    });
    expect(release.project.componentCommands?.builds['worker-build']).toMatchObject({
      cwd: 'apps/worker',
      args: ['run', 'build:fallback'],
    });

    const repo = await tempRoot('per-role-fallback-adopt-');
    await writeFile(path.join(repo, 'bun.lock'), '{}\n');
    /* Root intentionally has NO build:fallback script — only apps/worker runs it. */
    await writeJson(path.join(repo, 'package.json'), {
      name: 'shop',
      private: true,
      scripts: { check: 'true', test: 'true' },
    });
    await writeJson(path.join(repo, 'apps/api/package.json'), {
      name: '@shop/api',
      scripts: { 'build:api': 'true' },
    });
    await writeJson(path.join(repo, 'apps/worker/package.json'), {
      name: '@shop/worker',
      scripts: {},
    });
    await expect(
      adoptManagedApplicationRelease({ release, projectRoot: repo }),
    ).rejects.toThrow(
      'Managed application runtime package script is missing: build:fallback',
    );

    await writeJson(path.join(repo, 'apps/worker/package.json'), {
      name: '@shop/worker',
      scripts: { 'build:fallback': 'true' },
    });
    const adopted = await adoptManagedApplicationRelease({ release, projectRoot: repo });
    expect(adopted.verifiedScripts).toEqual(['check', 'test']);
  });

  test('devkit-doctor verifies per-role build scripts in each role package, not in root package.json', async () => {
    const repo = await tempRoot('per-role-doctor-build-');
    await mkdir(path.join(repo, 'scripts/release'), { recursive: true });
    await mkdir(path.join(repo, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(repo, 'node_modules/stitchdevkit'));
    await writeFile(path.join(repo, 'bun.lock'), '{}\n');
    /* Root intentionally has NO "build" script, while both role packages do. */
    await writeJson(path.join(repo, 'package.json'), {
      name: 'shop',
      private: true,
      scripts: { check: 'true', test: 'true' },
    });
    await writeJson(path.join(repo, 'apps/api/package.json'), {
      name: '@shop/api',
      scripts: { build: 'true', check: 'true', test: 'true' },
    });
    await writeJson(path.join(repo, 'apps/web/package.json'), {
      name: '@shop/web',
      scripts: { build: 'true', check: 'true', test: 'true' },
    });
    await writeFile(
      path.join(repo, 'scripts/release/project-config.ts'),
      [
        `import { bunApiRole, defineManagedApplicationRelease, nextAppRole } from ${JSON.stringify(RELEASE_INDEX)};`,
        'export const managedApplicationRelease = defineManagedApplicationRelease({',
        '  application: {',
        "    id: 'shop',",
        "    scripts: { check: 'check', test: 'test' },",
        '    resourceBudget: { memoryMb: 512, cpuPercent: 100 },',
        "    runtime: { launcher: '/usr/local/bin/bun', user: 'shop', group: 'shop' },",
        '    roles: [',
        "      bunApiRole({ id: 'api', dir: 'apps/api' }),",
        "      nextAppRole({ id: 'web', dir: 'apps/web' }),",
        '    ],',
        '  },',
        '  project: {',
        "    branch: 'main',",
        "    stateDirectories: ['logs', 'runtime'],",
        "    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\\\bReferenceError\\\\b'] },",
        '  },',
        '});',
        '',
      ].join('\n'),
    );

    const passedChecks = await operationalChecks(repo, undefined);
    const buildPassed = passedChecks.find(
      (check) => check.id === 'release-build-scripts',
    );
    expect(buildPassed).toMatchObject({ status: 'passed', blocking: false });
    expect(buildPassed?.detail).toContain('apps/api/package.json#build');
    expect(buildPassed?.detail).toContain('apps/web/package.json#build');

    /* Negative control: put "build" in root, remove "build" from apps/web — doctor must fail on apps/web! */
    await writeJson(path.join(repo, 'package.json'), {
      name: 'shop',
      private: true,
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    await writeJson(path.join(repo, 'apps/web/package.json'), {
      name: '@shop/web',
      scripts: { check: 'true', test: 'true' },
    });
    const failedChecks = await operationalChecks(repo, undefined);
    const buildFailed = failedChecks.find(
      (check) => check.id === 'release-build-scripts',
    );
    expect(buildFailed).toMatchObject({ status: 'failed', blocking: true });
    expect(buildFailed?.detail).toContain(
      'web-build: apps/web/package.json has no "build" script',
    );
  }, 60_000);

  test('runtime passport without scripts.build passes schema, seal check and node projection reading', async () => {
    const release = boundManagedApplicationRelease({
      application: {
        id: 'shop',
        scripts: { check: 'check', test: 'test' },
        stateExporter: 'stitchkit-managed-server/v1',
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: RUNTIME,
        roles: [
          bunApiRole({ id: 'api', dir: 'apps/api' }),
          nextAppRole({ id: 'web', dir: 'apps/web' }),
        ],
      },
      project: PROJECT,
    });

    const releaseSha = 'a'.repeat(40);
    const manifest = createProductionRuntimeManifest({
      project: release.project,
      repositoryId: 'example/shop',
      placements: [],
      releaseSha,
      previousSha: null,
      issuedPorts: { 'api:PORT': '4100', 'web:PORT': '3100' },
    });
    const passport = manifest?.managedApplicationRuntime;
    expect(passport).toBeDefined();
    if (!passport) throw new Error('expected sealed runtime passport');
    expect(passport.declaration.scripts.build).toBeUndefined();
    expect(ManagedApplicationRuntimePassportSchema.parse(passport)).toEqual(passport);
    expect(passportMatchesItsSeal(passport)).toBe(true);

    /* Real node projection reader accepts the passport without scripts.build and matches runtime state. */
    const runtimeRoot = await tempRoot('passport-no-build-projection-');
    const stateFile = path.join(
      runtimeRoot,
      MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
    );
    await writeJson(stateFile, {
      schema: 'managed-application-runtime-server-state/v1',
      identity: {
        ...passport.identity,
        targetId: passport.declaration.runtime.targetId,
      },
      applicationId: passport.declaration.applicationId,
      releaseSha,
      declarationSha256: passport.declarationSha256,
      reportedAt: '2026-12-09T12:00:00.000Z',
      readiness: 'ready',
      lifecycle: { status: 'unknown', reason: 'not-exported' },
    });

    const projection = await readManagedApplicationRuntimeProjection({
      runtimeRoot,
      passport,
    });
    expect(projection.state).toMatchObject({
      status: 'observed',
      value: { readiness: 'ready', applicationId: 'shop' },
    });
  });
});
