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
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';

/*
 * Four consumers' release projects, resolved and compared: forty-six fields were
 * the same in all four and five more followed from the application's id and
 * root, each typed by hand in every consumer. A managed application now leaves
 * them out. What it gets must be the project it used to write — so the full
 * form below is the long hand a consumer wrote, and the short form must resolve
 * to it.
 */

const application: BoundManagedApplicationReleaseInput['application'] = {
  schema: 'managed-application-release/v1',
  id: 'small-worker',
  packageRoot: '.',
  entrypoint: 'dist/index.js',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  outputs: ['dist'],
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
  runtime: {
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
const shortApplication: BoundManagedApplicationReleaseInput['application'] = {
  id: 'small-worker',
  entrypoint: 'dist/index.js',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  outputs: ['dist'],
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  resourceLimits: { gates: { memoryMb: 2048 }, builds: { memoryMb: 512 } },
  runtime: {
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

const shortForm = (): BoundManagedApplicationReleaseInput => ({
  application: shortApplication,
  project: {
    productRelease: { unit: { shippingPaths, versionStrategy } },
    branch: 'main',
    sshHost: 'release-host',
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals,
  },
});

const longForm = (): BoundManagedApplicationReleaseInput => ({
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
function resolved(input: BoundManagedApplicationReleaseInput): string {
  const release = boundManagedApplicationRelease(input);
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
    const project = boundManagedApplicationRelease(input).project;
    expect(project.lockWaitSeconds).toBe(1_200);
    expect(project.candidate).toEqual({
      ttlSeconds: 86_400,
      identityFiles: ['bun.lock', 'scripts/release/bun.lock'],
    });
    expect(project.productRelease?.unit.tagPrefix).toBe('release-');
    expect(project.productRelease?.unit.changelog).toBe('CHANGELOG.md');
  });

  test('the commands the plan never runs are the ones it does, not a second script', () => {
    const release = boundManagedApplicationRelease(shortForm());
    const test = release.project.componentCommands?.gates['small-worker-test'];
    const build = release.project.componentCommands?.builds['small-worker-build'];
    if (!test || !build) throw new Error('the preset names its test gate and build');
    expect(release.project.commands.gates.args).toEqual(test.args);
    expect(release.project.commands.build.args).toEqual(build.args);
  });

  test("a kit asked for by name is the application's own service in the unit", () => {
    const input = shortForm();
    input.application.runtime.wireServices = [{ kit: 'fixture-kit' }];
    const release = boundManagedApplicationRelease(input);
    expect(
      release.project.processSupervisor.runtimeBindings?.processes['small-worker']?.boot
        ?.wireServices,
    ).toEqual([{ kit: 'fixture-kit', projectId: release.declaration.id }]);
  });

  test('the removed node-worker-caller capability is refused by name, project-metrics is not', () => {
    /* shortForm shares its application object, so the declaration is copied, never edited. */
    const withSockets = (
      nodeSockets: NodeSocketCapability[],
    ): BoundManagedApplicationReleaseInput => {
      const input = shortForm();
      return {
        ...input,
        application: {
          ...input.application,
          runtime: { ...input.application.runtime, nodeSockets },
        },
      };
    };
    expect(
      boundManagedApplicationRelease(withSockets(['project-metrics'])).project
        .processSupervisor.runtimeBindings?.processes['small-worker']?.boot?.nodeSockets,
    ).toEqual(['project-metrics']);
    expect(() =>
      // @ts-expect-error the capability left the closed vocabulary
      boundManagedApplicationRelease(withSockets(['node-worker-caller'])),
    ).toThrow(/node-worker-caller was removed in 0\.239\.1/);
    expect(() =>
      // @ts-expect-error not in the vocabulary at all
      boundManagedApplicationRelease(withSockets(['nonsense'])),
    ).toThrow(/invalid_value/);
    const project = boundManagedApplicationRelease(shortForm()).project;
    expect(
      ReleaseProjectSchema.safeParse({ ...project, nodeWorkerCallerGrant: {} }).error
        ?.message,
    ).toContain('nodeWorkerCallerGrant was removed in 0.239.1');
  });

  test('what the defaults filled in is printed, not hidden', () => {
    const explained = JSON.parse(
      explainReleaseProject(boundManagedApplicationRelease(shortForm()).project),
    );
    expect(explained.retainedReleases).toBe(3);
    expect(explained.repositoryRoot).toBe('/srv/small-worker/repo.git');
    expect(explained.runtime.inspect).toMatch(/^\[function /);
  });

  /*
   * The paths that followed from the root were the node's all along: the repository, the registry
   * and the environment file are where the node keeps them. A declaration that still writes one is
   * refused by name, so a stale field cannot silently outlive the move to the node.
   */
  test('a fact of a machine written into the declaration is refused by name', () => {
    const input = shortForm();
    const { runtimeRoot, environmentFile, ...runtime } = input.application.runtime;
    const { sshHost, repositoryRoot, ...project } = input.project;
    /* Positive control: without them the declaration is defined, and holds none of them. */
    const declared = defineManagedApplicationRelease({
      ...input,
      application: { ...input.application, runtime },
      project,
    });
    for (const field of ['sshHost', 'repositoryRoot', 'runtimeRoot', 'environmentFile'])
      expect(Object.hasOwn(declared.project, field)).toBe(false);
    const stalePlaces: ['runtime' | 'project', string, string][] = [
      ['runtime', 'runtimeRoot', runtimeRoot ?? '/srv/small-worker'],
      ['runtime', 'environmentFile', environmentFile ?? '/etc/small-worker.env'],
      ['project', 'sshHost', sshHost ?? 'node'],
      ['project', 'repositoryRoot', repositoryRoot ?? '/srv/small-worker/repo.git'],
    ];
    for (const [where, field, value] of stalePlaces) {
      const stale = { runtime: { ...runtime }, project: { ...project } };
      Reflect.set(stale[where], field, value);
      expect(() =>
        defineManagedApplicationRelease({
          ...input,
          application: { ...input.application, runtime: stale.runtime },
          project: stale.project,
        }),
      ).toThrow(field);
    }
    /* All of them at once are one refusal that names each and says what replaces them. */
    /* An earlier declaration is data today's types never described: handed over untyped. */
    const everyFact = () =>
      Reflect.apply(defineManagedApplicationRelease, undefined, [
        {
          ...input,
          application: {
            ...input.application,
            runtime: { ...runtime, runtimeRoot: '/srv/x', environmentFile: '/etc/x/env' },
          },
          project: { ...project, sshHost: 'node', repositoryRoot: '/srv/x/repo.git' },
        },
      ]);
    expect(everyFact).toThrow(
      'node-fact-in-declaration: application.runtime.runtimeRoot, application.runtime.environmentFile, project.sshHost, project.repositoryRoot are facts of the node the deployment runs on',
    );
    expect(everyFact).toThrow('devkit bind <environment> --node <ssh alias>');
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
