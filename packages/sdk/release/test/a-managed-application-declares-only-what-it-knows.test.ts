import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createBunRuntimeAdapter } from '../src/adapters/bun-runtime.ts';
import type { NodeSocketCapability } from '../src/contract/node-sockets.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { DEFAULT_SYSTEMD_START_LIMIT } from '../src/contract/systemd-policy.ts';
import { hashIdentityFiles } from '../src/engine/candidate.ts';
import { MANAGED_APPLICATION_PROJECT_DEFAULTS } from '../src/managed-application/managed-application-project-defaults.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';

/*
 * Four consumers' release projects, resolved and compared: forty-six fields were
 * the same in all four and five more followed from the application's id and
 * root, each typed by hand in every consumer. A managed application now leaves
 * them out. What it gets must be the project it used to write — so the full
 * form below is the long hand a consumer wrote, and the short form must resolve
 * to it.
 */

const application: DefineManagedApplicationReleaseInput['application'] = {
  schema: 'managed-application-release/v1',
  id: 'small-worker',
  packageRoot: '.',
  entrypoint: 'dist/index.js',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  outputs: ['dist'],
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
  runtime: {
    mode: 'systemd',
    runtimeRoot: '/srv/small-worker',
    environmentFile: '/etc/small-worker/env',
    unit: 'small-worker.service',
    launcher: '/usr/local/bin/bun',
    user: 'worker',
    group: 'worker',
    policy: {
      memoryHigh: 'memory-max',
      memorySwap: 'disabled',
      tasksMax: 128,
      oomPolicy: 'stop',
      killMode: 'mixed',
      restart: { condition: 'on-failure', delayMs: 5_000 },
      startLimit: DEFAULT_SYSTEMD_START_LIMIT,
    },
    probe: { kind: 'application-state', timeoutMs: 30_000 },
  },
  resourceBudget: { memoryMb: 200, cpuPercent: 100 },
  stateExporter: 'stitchkit-application-snapshot/v1',
  shutdown: { gracePeriodMs: 30_000, forceTimeoutMs: 5_000 },
};

/* The same application with everything the schema answers left out. */
const shortApplication: DefineManagedApplicationReleaseInput['application'] = {
  id: 'small-worker',
  entrypoint: 'dist/index.js',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  outputs: ['dist'],
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
  runtime: {
    mode: 'systemd',
    runtimeRoot: '/srv/small-worker',
    environmentFile: '/etc/small-worker/env',
    unit: 'small-worker.service',
    launcher: '/usr/local/bin/bun',
    user: 'worker',
    group: 'worker',
    probe: { kind: 'application-state', timeoutMs: 30_000 },
  },
  resourceBudget: { memoryMb: 200, cpuPercent: 100 },
  stateExporter: 'stitchkit-application-snapshot/v1',
};

const shippingPaths = ['bun.lock', 'package.json', 'scripts', 'src', 'vendor'];
const versionStrategy: { kind: 'calendar'; timeZone: string } = {
  kind: 'calendar',
  timeZone: 'UTC',
};
const runtimeErrorSignals = { errorLog: [], combinedLog: ['"level":"error"'] };

const shortForm = (): DefineManagedApplicationReleaseInput => ({
  application: shortApplication,
  project: {
    productRelease: { unit: { shippingPaths, versionStrategy } },
    branch: 'main',
    sshHost: 'release-host',
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals,
  },
});

const longForm = (): DefineManagedApplicationReleaseInput => ({
  application,
  observation: { deploymentId: 'primary', environment: 'production' },
  project: {
    productRelease: {
      unit: {
        id: 'small-worker',
        kind: 'application',
        manifest: 'package.json',
        tagPrefix: 'v',
        changelog: 'CHANGELOG.md',
        shippingPaths,
        targets: ['production'],
        members: [],
        versionStrategy,
      },
      registryFile: '/srv/small-worker/state/runtime/product-release-registry.json',
      target: 'production',
    },
    branch: 'main',
    sshHost: 'release-host',
    repositoryRoot: '/srv/small-worker/repo.git',
    environmentLink: '.env',
    verificationReportFile: 'runtime/last-release-verification.json',
    attemptReportFile: 'runtime/last-release-attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
    stateDirectories: ['data', 'logs', 'runtime'],
    retainedReleases: 3,
    lockWaitSeconds: 300,
    runtime: createBunRuntimeAdapter({
      packageFile: 'package.json',
      lockfile: 'bun.lock',
    }),
    commands: {
      gates: {
        executable: 'bun',
        args: ['run', 'test'],
        buildResourceLimits: { memoryMb: 2048 },
      },
      install: {
        executable: 'bun',
        args: ['run', 'install:boundaries'],
        buildResourceLimits: { memoryMb: 512 },
      },
      build: {
        executable: 'bun',
        args: ['run', 'build'],
        buildResourceLimits: { memoryMb: 512 },
      },
    },
    candidate: {
      ttlSeconds: 86_400,
      identityFiles: ['bun.lock'],
    },
    impact: { ignoredPaths: ['docs/**', 'README.md'] },
    runtimeErrorSignals,
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  },
});

/* Functions compare by what they are, not by identity: two adapters built alike are alike. */
function resolved(input: DefineManagedApplicationReleaseInput): string {
  const release = defineManagedApplicationRelease(input);
  return JSON.stringify(
    [release.project, release.declaration, release.componentGraph],
    (_key, value) => (typeof value === 'function' ? `[function ${value.name}]` : value),
  );
}

describe('a managed application declares only what it knows', () => {
  test('the short form resolves to exactly the project the long form wrote', () => {
    expect(resolved(shortForm())).toBe(resolved(longForm()));
  });

  test('negative control: a long form that differs in one default is told apart', () => {
    const long = longForm();
    long.project.retainedReleases = 4;
    expect(resolved(shortForm())).not.toBe(resolved(long));
    const slower = longForm();
    slower.application = {
      ...application,
      shutdown: { gracePeriodMs: 60_000, forceTimeoutMs: 5_000 },
    };
    expect(resolved(shortForm())).not.toBe(resolved(slower));
  });

  /* A stop signals the application, which drains the work its children are doing. */
  test('a managed unit sends the stop signal to the main process only', () => {
    expect(resolved(shortForm())).toContain('"killMode":"mixed"');
    expect(resolved(shortForm())).not.toContain('"killMode":"control-group"');
  });

  test('a field the project declares wins over the default, one level deep', () => {
    const input = shortForm();
    input.project.lockWaitSeconds = 1_200;
    input.project.candidate = { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] };
    input.project.productRelease = {
      unit: { shippingPaths, versionStrategy, tagPrefix: 'release-' },
    };
    const project = defineManagedApplicationRelease(input).project;
    expect(project.lockWaitSeconds).toBe(1_200);
    expect(project.candidate).toEqual({
      ttlSeconds: 86_400,
      identityFiles: ['bun.lock', 'scripts/release/bun.lock'],
    });
    expect(project.productRelease?.unit.tagPrefix).toBe('release-');
    expect(project.productRelease?.unit.changelog).toBe('CHANGELOG.md');
  });

  test('the commands the plan never runs are the ones it does, not a second script', () => {
    const release = defineManagedApplicationRelease(shortForm());
    const test = release.project.componentCommands?.gates['small-worker-test'];
    const build = release.project.componentCommands?.builds['small-worker-build'];
    if (!test || !build) throw new Error('the preset names its test gate and build');
    expect(release.project.commands.gates.args).toEqual(test.args);
    expect(release.project.commands.build.args).toEqual(build.args);
  });

  test("a kit asked for by name is the application's own service in the unit", () => {
    const input = shortForm();
    if (input.application.runtime.mode !== 'systemd')
      throw new Error('Managed fixture required');
    input.application.runtime.wireServices = [{ kit: 'fixture-kit' }];
    const release = defineManagedApplicationRelease(input);
    expect(
      release.project.processSupervisor.runtimeBindings?.processes['small-worker']?.boot
        ?.wireServices,
    ).toEqual([{ kit: 'fixture-kit', projectId: release.declaration.id }]);
  });

  test('the removed node-worker-caller capability is refused by name, project-metrics is not', () => {
    /* shortForm shares its application object, so the declaration is copied, never edited. */
    const withSockets = (
      nodeSockets: NodeSocketCapability[],
    ): DefineManagedApplicationReleaseInput => {
      const input = shortForm();
      if (input.application.runtime.mode !== 'systemd')
        throw new Error('Managed fixture required');
      return {
        ...input,
        application: {
          ...input.application,
          runtime: { ...input.application.runtime, nodeSockets },
        },
      };
    };
    expect(
      defineManagedApplicationRelease(withSockets(['project-metrics'])).project
        .processSupervisor.runtimeBindings?.processes['small-worker']?.boot?.nodeSockets,
    ).toEqual(['project-metrics']);
    expect(() =>
      // @ts-expect-error the capability left the closed vocabulary
      defineManagedApplicationRelease(withSockets(['node-worker-caller'])),
    ).toThrow(/node-worker-caller was removed in 0\.239\.1/);
    expect(() =>
      // @ts-expect-error not in the vocabulary at all
      defineManagedApplicationRelease(withSockets(['nonsense'])),
    ).toThrow(/invalid_value/);
    const project = defineManagedApplicationRelease(shortForm()).project;
    expect(
      ReleaseProjectSchema.safeParse({ ...project, nodeWorkerCallerGrant: {} }).error
        ?.message,
    ).toContain('nodeWorkerCallerGrant was removed in 0.239.1');
  });

  test('what the defaults filled in is printed, not hidden', () => {
    const explained = JSON.parse(
      explainReleaseProject(defineManagedApplicationRelease(shortForm()).project),
    );
    expect(explained.retainedReleases).toBe(3);
    expect(explained.repositoryRoot).toBe('/srv/small-worker/repo.git');
    expect(explained.runtime.inspect).toMatch(/^\[function /);
  });

  test('a path that follows from the root is refused by name when there is no root', () => {
    const input = shortForm();
    input.application = application;
    const runtime = { ...input.application.runtime };
    delete runtime.runtimeRoot;
    input.application = { ...input.application, runtime };
    expect(() => defineManagedApplicationRelease(input)).toThrow(
      'small-worker declares no runtime root, so productRelease.registryFile cannot be derived from it',
    );
    /* Declared, the paths no longer need the root at all. */
    input.project.repositoryRoot = '/var/lib/small-worker/repo.git';
    input.project.productRelease = {
      unit: { shippingPaths, versionStrategy },
      registryFile: '/var/lib/small-worker/registry.json',
    };
    expect(defineManagedApplicationRelease(input).project.repositoryRoot).toBe(
      '/var/lib/small-worker/repo.git',
    );
  });
});

describe('the default candidate identity', () => {
  const tempRoot = temporaryRoots();

  /* A file named but absent fails the candidate, so every default must exist in a consumer. */
  test('names only files a consumer holds, and none of a vendor directory it does not', async () => {
    const root = await tempRoot('devkit-identity-defaults-');
    const { identityFiles } = MANAGED_APPLICATION_PROJECT_DEFAULTS.candidate;
    for (const file of identityFiles) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), `${file}\n`);
    }
    expect(Object.keys(await hashIdentityFiles(root, [...identityFiles])).sort()).toEqual(
      [...identityFiles].sort(),
    );
    expect(identityFiles).toEqual(['bun.lock']);
    expect(identityFiles).not.toContain('.devkit/gate.json');
    /* The lock of a separate release package is the project's to name; the runner refuses it unnamed. */
    expect(identityFiles).not.toContain('scripts/release/bun.lock');
    expect(identityFiles).not.toContain('.devkit/dependencies.json');
    /* The negative control: the directory the old default named does not exist in that layout. */
    await expect(hashIdentityFiles(root, ['vendor/stitchdevkit'])).rejects.toThrow(
      'release-tree-file-missing: vendor/stitchdevkit is named by candidate.identityFiles',
    );
  });
});
