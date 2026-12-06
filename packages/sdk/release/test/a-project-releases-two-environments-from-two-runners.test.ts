import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { assertArtifactRootSafe, buildReleaseArtifact } from '../src/artifact/bundle.ts';
import { assertRunnerEntrypointInsideProject } from '../src/artifact/project-containment.ts';
import { WireKitProjectIdSchema } from '../src/contract/wire-service-contract.ts';
import { deploymentProcessPrefix } from '../src/managed-application/application-role.ts';
import {
  inspectManagedApplicationFirstHost,
  type ManagedApplicationFirstHostDriver,
} from '../src/managed-application/managed-application-first-host.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import {
  releaseDeployConfigOf,
  runReleaseProjectCommand,
} from '../src/release/project-command.ts';

const projectRoot = '/work/small-worker';
const tempRoot = temporaryRoots();

const managedInput: DefineManagedApplicationReleaseInput = {
  application: {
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
  },
  project: {
    productRelease: {
      unit: {
        shippingPaths: ['bun.lock', 'package.json', 'scripts', 'src'],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      },
    },
    branch: 'main',
    sshHost: 'release-host',
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
  },
};
const managedApplicationRelease = defineManagedApplicationRelease(managedInput);

const readyHostDriver: ManagedApplicationFirstHostDriver = {
  observePath: async (target) => ({
    kind:
      target.endsWith('/env') || target.endsWith('.env') || target.endsWith('.json')
        ? 'file'
        : 'directory',
    symbolicLink: false,
  }),
  executable: async () => true,
  bareRepository: async () => 'bare',
  productReleaseRegistry: async () => ({ status: 'ok', publications: 0 }),
};

describe('a project releases two environments from two runners', () => {
  test('custom runner derives an isolated artifact root, parameterizes usage and refuses unsafe paths', async () => {
    const customRunner = 'scripts/release/stage-runner.ts';
    const expectedSlug = `stage-runner-${sha256Hex(customRunner).slice(0, 8)}`;
    const stageConfig = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
      { runner: customRunner },
    );
    expect(stageConfig.runnerEntrypoint).toBe(path.join(projectRoot, customRunner));
    expect(stageConfig.artifactRoot).toBe(
      path.join(projectRoot, '.release-artifacts', 'deployments', expectedSlug),
    );

    const normalizedDefault = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
      { runner: './scripts/release/runner.ts' },
    );
    expect(normalizedDefault.runnerEntrypoint).toBe(
      path.join(projectRoot, 'scripts/release/runner.ts'),
    );
    expect(normalizedDefault.artifactRoot).toBe(
      path.join(projectRoot, '.release-artifacts'),
    );

    const explicitRelative = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
      {
        runner: customRunner,
        artifactRoot: '.release-artifacts/deployments/custom-stage',
      },
    );
    expect(explicitRelative.artifactRoot).toBe(
      path.join(projectRoot, '.release-artifacts/deployments/custom-stage'),
    );

    const explicitAbsolute = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
      { runner: customRunner, artifactRoot: '/var/tmp/custom-stage-artifacts' },
    );
    expect(explicitAbsolute.artifactRoot).toBe('/var/tmp/custom-stage-artifacts');

    for (const invalidRunner of [
      '../outside.ts',
      'scripts/../../outside.ts',
      '/etc/runner.ts',
      'scripts/release/runner.ts/',
      'scripts/release/runner.ts\\',
      '',
      '   ',
      '.',
    ]) {
      expect(() =>
        releaseDeployConfigOf({ managedApplicationRelease }, projectRoot, {
          runner: invalidRunner,
        }),
      ).toThrow('Release runner');
      await expect(
        runReleaseProjectCommand({
          declaration: { managedApplicationRelease },
          projectRoot,
          args: ['--help'],
          runner: invalidRunner,
        }),
      ).rejects.toThrow('Release runner');
    }

    for (const [invalidArtifactRoot, reason] of [
      ['.', 'cannot be the project root'],
      [projectRoot, 'cannot be the project root'],
      ['..', 'cannot be the project root or an ancestor of it'],
      ['../..', 'cannot be the project root or an ancestor of it'],
      ['/', 'cannot be the project root or an ancestor of it'],
      [path.dirname(projectRoot), 'cannot be the project root or an ancestor of it'],
      ['.release-artifacts', 'cannot use the root .release-artifacts directory'],
      ['.release-artifacts/deployments', 'cannot be the shared deployments directory'],
      [
        '.release-artifacts/custom-stage',
        'must live under .release-artifacts/deployments/<name>',
      ],
    ] satisfies [string, string][]) {
      expect(() =>
        releaseDeployConfigOf({ managedApplicationRelease }, projectRoot, {
          runner: customRunner,
          artifactRoot: invalidArtifactRoot,
        }),
      ).toThrow(reason);
    }

    /* Exporting releaseDeployConfig must fail closed when combined with runner/artifactRoot overrides. */
    const explicitDeployConfig = releaseDeployConfigOf(
      { managedApplicationRelease },
      projectRoot,
    );
    expect(
      releaseDeployConfigOf({ releaseDeployConfig: explicitDeployConfig }, projectRoot),
    ).toBe(explicitDeployConfig);
    expect(() =>
      releaseDeployConfigOf({ releaseDeployConfig: explicitDeployConfig }, projectRoot, {
        runner: customRunner,
      }),
    ).toThrow('cannot be combined with runner or artifactRoot overrides');
    expect(() =>
      releaseDeployConfigOf({ releaseDeployConfig: explicitDeployConfig }, projectRoot, {
        artifactRoot: '/var/tmp/override-artifacts',
      }),
    ).toThrow('cannot be combined with runner or artifactRoot overrides');
    await expect(
      runReleaseProjectCommand({
        declaration: { releaseDeployConfig: explicitDeployConfig },
        projectRoot,
        args: ['explain'],
        runner: customRunner,
      }),
    ).rejects.toThrow('cannot be combined with runner or artifactRoot overrides');

    const out: string[] = [];
    const errors: string[] = [];
    const previous = process.exitCode;
    process.exitCode = 0;
    try {
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot,
        args: ['--help'],
        runner: customRunner,
        write: (line) => out.push(line),
        writeError: (text) => errors.push(text),
      });
      expect(process.exitCode).toBe(0);
      expect(out.join('\n')).toStartWith(
        `Usage: bun ${customRunner} <command> [options]`,
      );

      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot,
        args: ['nonesuch'],
        runner: customRunner,
        write: (line) => out.push(line),
        writeError: (text) => errors.push(text),
      });
      expect(process.exitCode).toBe(2);
      expect(errors.join('\n')).toStartWith(
        `error: unknown command: nonesuch\n\nUsage: bun ${customRunner} <command> [options]`,
      );
    } finally {
      process.exitCode = previous ?? 0;
    }
  });

  test('deploymentProcessPrefix avoids collisions across pairs and always satisfies WireKit 63-char bounds', () => {
    expect(deploymentProcessPrefix('small-worker')).toBe('small-worker');
    expect(
      deploymentProcessPrefix('small-worker', {
        deploymentId: 'primary',
        environment: 'production',
      }),
    ).toBe('small-worker');
    expect(
      deploymentProcessPrefix('small-worker', {
        deploymentId: 'primary',
        environment: 'stage',
      }),
    ).toBe('small-worker-stage');

    const distinctPairs = [
      { deploymentId: 'primary', environment: 'canary' },
      { deploymentId: 'canary', environment: 'production' },
      { deploymentId: 'primary', environment: 'stage-a' },
      { deploymentId: 'stage', environment: 'a' },
      { deploymentId: 'eu-west', environment: 'stage' },
      { deploymentId: 'eu', environment: 'west-stage' },
    ];
    const prefixes = distinctPairs.map((observation) =>
      deploymentProcessPrefix('small-worker', observation),
    );
    expect(new Set(prefixes).size).toBe(distinctPairs.length);
    for (const prefix of prefixes) {
      expect(WireKitProjectIdSchema.safeParse(prefix).success).toBe(true);
    }

    const longApp = 'very-long-application-identifier-with-many-words-included';
    const longPrimaryA = deploymentProcessPrefix(longApp, {
      deploymentId: 'primary',
      environment: 'staging-preview-alpha-one',
    });
    const longPrimaryB = deploymentProcessPrefix(longApp, {
      deploymentId: 'primary',
      environment: 'staging-preview-alpha-two',
    });
    const longSecondary = deploymentProcessPrefix(longApp, {
      deploymentId: 'regional-cluster-west',
      environment: 'staging-preview-alpha-one',
    });
    for (const value of [longPrimaryA, longPrimaryB, longSecondary]) {
      expect(value.length).toBeLessThanOrEqual(63);
      expect(WireKitProjectIdSchema.safeParse(value).success).toBe(true);
    }
    expect(new Set([longPrimaryA, longPrimaryB, longSecondary]).size).toBe(3);
  });

  test('non-default observation scopes process names and wire kit ids while first-host accepts stage and multi-role systemd', async () => {
    const systemdRuntime = (overrides: {
      runtimeRoot?: string;
      environmentFile?: string;
      unit: string;
      wireServices?: { kit: string }[];
    }): {
      mode: 'systemd';
      runtimeRoot: string;
      environmentFile: string;
      unit: string;
      launcher: string;
      user: string;
      group: string;
      probe: { kind: 'application-state'; timeoutMs: number };
      wireServices?: { kit: string }[];
    } => ({
      mode: 'systemd',
      runtimeRoot: overrides.runtimeRoot ?? '/srv/small-worker',
      environmentFile: overrides.environmentFile ?? '/etc/small-worker/env',
      unit: overrides.unit,
      launcher: '/usr/local/bin/bun',
      user: 'worker',
      group: 'worker',
      probe: {
        kind: 'application-state',
        timeoutMs: 30_000,
      },
      ...(overrides.wireServices ? { wireServices: overrides.wireServices } : {}),
    });
    const prodRelease = defineManagedApplicationRelease({
      ...managedInput,
      application: {
        ...managedInput.application,
        runtime: systemdRuntime({
          unit: 'small-worker.service',
          wireServices: [{ kit: 'example-wire-kit' }],
        }),
      },
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const stageRelease = defineManagedApplicationRelease({
      ...managedInput,
      application: {
        ...managedInput.application,
        runtime: systemdRuntime({
          runtimeRoot: '/srv/small-worker-stage',
          environmentFile: '/etc/small-worker/stage.env',
          unit: 'small-worker-stage.service',
          wireServices: [{ kit: 'example-wire-kit' }],
        }),
      },
      observation: { deploymentId: 'primary', environment: 'stage' },
    });

    expect(prodRelease.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker',
    ]);
    expect(stageRelease.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker-stage',
    ]);
    expect(
      stageRelease.project.runtimeManifest?.targets.map((entry) => entry.id),
    ).toEqual(['small-worker']);

    const prodBindings = prodRelease.project.processSupervisor.runtimeBindings;
    expect(prodBindings?.kind).toBe('systemd');
    if (prodBindings?.kind === 'systemd') {
      expect(prodBindings.processes['small-worker']?.boot?.wireServices).toEqual([
        { kit: 'example-wire-kit', projectId: 'small-worker' },
      ]);
    }
    const stageBindings = stageRelease.project.processSupervisor.runtimeBindings;
    expect(stageBindings?.kind).toBe('systemd');
    if (stageBindings?.kind === 'systemd') {
      expect(stageBindings.processes['small-worker-stage']?.boot?.wireServices).toEqual([
        { kit: 'example-wire-kit', projectId: 'small-worker-stage' },
      ]);
    }

    const stageFirstHost = await inspectManagedApplicationFirstHost({
      release: stageRelease,
      driver: readyHostDriver,
    });
    expect(stageFirstHost.status).toBe('ready');
    expect(
      stageFirstHost.checks.find((check) => check.id === 'supervisor-binding'),
    ).toMatchObject({
      status: 'ready',
      detail: 'Managed systemd binding is revision-bound to small-worker-stage.service',
    });

    const multiRoleSystemdStage = defineManagedApplicationRelease({
      ...managedInput,
      application: {
        ...managedInput.application,
        runtime: systemdRuntime({
          runtimeRoot: '/srv/small-worker-stage',
          environmentFile: '/etc/small-worker/stage.env',
          unit: 'small-worker-stage-api.service',
        }),
        roles: [
          {
            id: 'api',
            entrypoint: 'dist/api.js',
            unit: 'small-worker-stage-api.service',
            readiness: { kind: 'application-state', timeoutMs: 30_000 },
          },
          {
            id: 'worker',
            entrypoint: 'dist/worker.js',
            unit: 'small-worker-stage-worker.service',
            processName: 'small-worker-stage-custom-worker',
            readiness: { kind: 'application-state', timeoutMs: 30_000 },
          },
        ],
      },
      observation: { deploymentId: 'primary', environment: 'stage' },
    });
    expect(multiRoleSystemdStage.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker-stage-api',
      'small-worker-stage-custom-worker',
    ]);

    /* A process name outside the deployment's prefix may be the one production holds: refused where it is declared. */
    const rolesNamedOutside = (processName: string) => () =>
      defineManagedApplicationRelease({
        ...managedInput,
        application: {
          ...managedInput.application,
          runtime: systemdRuntime({
            runtimeRoot: '/srv/small-worker-stage',
            environmentFile: '/etc/small-worker/stage.env',
            unit: 'small-worker-stage-api.service',
          }),
          roles: [
            {
              id: 'api',
              entrypoint: 'dist/api.js',
              unit: 'small-worker-stage-api.service',
              processName,
              readiness: { kind: 'application-state', timeoutMs: 30_000 },
            },
          ],
        },
        observation: { deploymentId: 'primary', environment: 'stage' },
      });
    for (const outside of [
      'custom-worker',
      'small-worker-api',
      'small-worker-stagecoach',
    ])
      expect(rolesNamedOutside(outside)).toThrow(
        'keeps its process names under small-worker-stage',
      );
    expect(rolesNamedOutside('small-worker-stage')).not.toThrow();

    /* Primary production is the one deployment whose names are its own to choose. */
    expect(
      defineManagedApplicationRelease({
        ...managedInput,
        application: {
          ...managedInput.application,
          roles: [
            {
              id: 'api',
              entrypoint: 'dist/api.js',
              unit: 'small-worker.service',
              processName: 'custom-worker',
              readiness: { kind: 'application-state', timeoutMs: 30_000 },
            },
          ],
        },
      }).project.processes.map((entry) => entry.name),
    ).toEqual(['custom-worker']);
    const multiRoleFirstHost = await inspectManagedApplicationFirstHost({
      release: multiRoleSystemdStage,
      driver: readyHostDriver,
    });
    expect(multiRoleFirstHost.status).toBe('ready');

    /* Negative control: a systemd binding missing a declared process fails first-host. */
    const brokenBindings: typeof stageRelease.project.processSupervisor.runtimeBindings =
      { kind: 'systemd', processes: {} };
    const brokenFirstHost = await inspectManagedApplicationFirstHost({
      release: {
        ...stageRelease,
        project: {
          ...stageRelease.project,
          processSupervisor: {
            ...stageRelease.project.processSupervisor,
            runtimeBindings: brokenBindings,
          },
        },
      },
      driver: readyHostDriver,
    });
    expect(brokenFirstHost.status).toBe('conflicting');
  });

  test('symlinked runner escaping the project root is refused by both runner dispatch and bundle', async () => {
    const workspace = await tempRoot('runner-symlink-escape-');
    const root = path.join(workspace, 'project');
    const outsideFile = path.join(workspace, 'outside-runner.ts');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), '.release-artifacts\n');
    await writeFile(outsideFile, 'export const escaped = true;\n');
    await symlink(outsideFile, path.join(root, 'scripts/release/escape-runner.ts'));

    await expect(
      runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot: root,
        args: ['explain'],
        runner: 'scripts/release/escape-runner.ts',
      }),
    ).rejects.toThrow('resolves outside the project root');

    const config = releaseDeployConfigOf({ managedApplicationRelease }, root, {
      runner: 'scripts/release/escape-runner.ts',
    });
    await expect(buildReleaseArtifact(config)).rejects.toThrow(
      'resolves outside the project root',
    );

    /* Control: an entrypoint written outside the project hides nothing behind a link. */
    await expect(
      assertRunnerEntrypointInsideProject(root, outsideFile),
    ).resolves.toBeUndefined();
  });

  test('an artifact root outside the project is judged by where it really is, not by a link on the way to it', async () => {
    const workspace = await tempRoot('artifact-root-outside-');
    const root = path.join(workspace, 'project');
    const elsewhere = path.join(workspace, 'elsewhere');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(elsewhere, 'artifacts'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), '.release-artifacts\n');
    const through = (link: string, target: string, leaf: string) => async () => {
      await symlink(target, path.join(workspace, link));
      await assertArtifactRootSafe(
        releaseDeployConfigOf({ managedApplicationRelease }, root, {
          artifactRoot: path.join(workspace, link, leaf),
        }),
      );
    };

    /* The way a system temporary directory is a link on a Mac: it leads somewhere else, outside. */
    await through('link-outside', elsewhere, 'artifacts')();
    /* Missing nested directories under an external ancestor link stay accepted. */
    await assertArtifactRootSafe(
      releaseDeployConfigOf({ managedApplicationRelease }, root, {
        artifactRoot: path.join(
          workspace,
          'link-outside',
          'missing',
          'nested',
          'artifacts',
        ),
      }),
    );
    /* The same shape leading back into the project, to it, or above it is a removal of the project. */
    await expect(through('link-into', root, 'scripts')()).rejects.toThrow(
      'resolves inside the project through a symbolic link',
    );
    await expect(through('link-above', workspace, 'project')()).rejects.toThrow(
      'resolves to the project root or an ancestor of it',
    );

    /* A broken ancestor symlink stops traversal with the exact broken-symlink contract error and cause. */
    const brokenLink = path.join(workspace, 'broken-link');
    await symlink(path.join(workspace, 'does-not-exist'), brokenLink);
    let brokenError: unknown;
    try {
      await assertArtifactRootSafe(
        releaseDeployConfigOf({ managedApplicationRelease }, root, {
          artifactRoot: path.join(brokenLink, 'nested', 'artifacts'),
        }),
      );
    } catch (error) {
      brokenError = error;
    }
    if (!(brokenError instanceof Error)) throw new Error('expected broken symlink error');
    expect(brokenError.message).toBe(
      `Release artifact root traverses a broken symbolic link: ${brokenLink}`,
    );
    expect(brokenError.cause).toBeDefined();

    /* An unreadable ancestor raises EACCES rather than walking past it as missing. */
    const bundlePath = path.resolve(import.meta.dir, '../src/artifact/bundle.ts');
    const accessResult = await runUnprivileged(`
      import { chmod, mkdir } from 'node:fs/promises';
      import path from 'node:path';
      import { assertArtifactRootSafe } from ${JSON.stringify(bundlePath)};
      const projectRoot = path.join(process.cwd(), 'project');
      const blocked = path.join(process.cwd(), 'blocked');
      await mkdir(projectRoot, { recursive: true });
      await mkdir(path.join(blocked, 'nested'), { recursive: true });
      await chmod(blocked, 0o000);
      try {
        const outcome = await assertArtifactRootSafe({
          projectRoot,
          artifactRoot: path.join(blocked, 'nested', 'artifacts'),
        }).then(
          () => ({ ok: true }),
          (error) => ({ ok: false, code: error?.code ?? null }),
        );
        console.log(JSON.stringify(outcome));
      } finally {
        await chmod(blocked, 0o755);
      }
    `);
    expect(accessResult).toEqual({ ok: false, code: 'EACCES' });
  });

  test('bundling production and stage runners back-to-back keeps both artifact roots intact', async () => {
    const root = await tempRoot('runner-bundle-isolation-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), '.release-artifacts\n');
    await writeFile(
      path.join(root, 'scripts/release/runner.ts'),
      'export const environment = "production";\n',
    );
    await writeFile(
      path.join(root, 'scripts/release/stage-runner.ts'),
      'export const environment = "stage";\n',
    );
    await git(root, 'init', '-b', 'main');
    await git(root, 'config', 'user.email', 'runner@example.com');
    await git(root, 'config', 'user.name', 'Runner Test');
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'two runners');

    const pm2EnvRelease = (environment: string) =>
      defineManagedApplicationRelease({
        ...managedInput,
        application: {
          ...managedInput.application,
          runtime: {
            mode: 'pm2',
            runtimeRoot: path.join(root, `runtime-${environment}`),
            environmentFile: path.join(root, `env-${environment}`),
          },
        },
        observation: { deploymentId: 'primary', environment },
        readiness: { async verify() {} },
      });
    const prodRelease = pm2EnvRelease('production');
    const stageRelease = pm2EnvRelease('stage');
    const stageRunner = 'scripts/release/stage-runner.ts';
    const stageArtifactRoot = releaseDeployConfigOf(
      { managedApplicationRelease: stageRelease },
      root,
      { runner: stageRunner },
    ).artifactRoot;
    const prodArtifactRoot = releaseDeployConfigOf(
      { managedApplicationRelease: prodRelease },
      root,
    ).artifactRoot;
    const readContext = async (artifactRoot: string) =>
      JSON.parse(
        await readFile(path.join(artifactRoot, 'release-launcher-context.json'), 'utf8'),
      );

    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease: stageRelease },
      projectRoot: root,
      args: ['bundle'],
      runner: stageRunner,
    });
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease: prodRelease },
      projectRoot: root,
      args: ['bundle'],
    });
    expect(
      await Bun.file(path.join(prodArtifactRoot, 'release-runner.js')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(stageArtifactRoot, 'release-runner.js')).exists(),
    ).toBe(true);
    expect((await readContext(prodArtifactRoot)).observation.environment).toBe(
      'production',
    );
    expect((await readContext(stageArtifactRoot)).observation.environment).toBe('stage');

    /* Re-bundling stage leaves production untouched as well. */
    await runReleaseProjectCommand({
      declaration: { managedApplicationRelease: stageRelease },
      projectRoot: root,
      args: ['bundle'],
      runner: stageRunner,
    });
    expect(
      await Bun.file(path.join(prodArtifactRoot, 'release-runner.js')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(stageArtifactRoot, 'release-runner.js')).exists(),
    ).toBe(true);
  }, 60_000);

  test('project.deployment propagates to observation, PM2/systemd process names and WireKit ids, and fails closed on disagreement', () => {
    const stagePm2 = defineManagedApplicationRelease({
      ...managedInput,
      application: {
        ...managedInput.application,
        runtime: {
          mode: 'pm2',
          runtimeRoot: '/srv/small-worker-stage',
          environmentFile: '/etc/small-worker/stage.env',
        },
      },
      project: {
        ...managedInput.project,
        deployment: { deploymentId: 'primary', environment: 'stage' },
      },
      readiness: { async verify() {} },
    });
    expect(stagePm2.project.observation).toEqual({
      enabled: true,
      deploymentId: 'primary',
      environment: 'stage',
    });
    expect(stagePm2.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker-stage',
    ]);

    const stageSystemd = defineManagedApplicationRelease({
      ...managedInput,
      application: {
        ...managedInput.application,
        runtime: {
          mode: 'systemd',
          runtimeRoot: '/srv/small-worker-stage',
          environmentFile: '/etc/small-worker/stage.env',
          unit: 'small-worker-stage.service',
          launcher: '/usr/local/bin/bun',
          user: 'worker',
          group: 'worker',
          probe: { kind: 'application-state', timeoutMs: 30_000 },
          wireServices: [{ kit: 'example-wire-kit' }],
        },
      },
      project: {
        ...managedInput.project,
        deployment: { deploymentId: 'primary', environment: 'stage' },
      },
    });
    expect(stageSystemd.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker-stage',
    ]);
    const stageBindings = stageSystemd.project.processSupervisor.runtimeBindings;
    expect(stageBindings?.kind).toBe('systemd');
    if (stageBindings?.kind === 'systemd') {
      expect(stageBindings.processes['small-worker-stage']?.boot?.wireServices).toEqual([
        { kit: 'example-wire-kit', projectId: 'small-worker-stage' },
      ]);
    }

    /* Matching observation + project.deployment agrees cleanly. */
    const matching = defineManagedApplicationRelease({
      ...managedInput,
      project: {
        ...managedInput.project,
        deployment: { deploymentId: 'primary', environment: 'stage' },
      },
      observation: { deploymentId: 'primary', environment: 'stage' },
    });
    expect(matching.project.processes.map((entry) => entry.name)).toEqual([
      'small-worker-stage',
    ]);

    /* Disagreeing observation and project.deployment fail closed. */
    expect(() =>
      defineManagedApplicationRelease({
        ...managedInput,
        project: {
          ...managedInput.project,
          deployment: { deploymentId: 'primary', environment: 'stage' },
        },
        observation: { deploymentId: 'primary', environment: 'production' },
      }),
    ).toThrow('disagrees with project.deployment');
    expect(() =>
      defineManagedApplicationRelease({
        ...managedInput,
        project: {
          ...managedInput.project,
          deployment: { deploymentId: 'canary', environment: 'stage' },
        },
        observation: { deploymentId: 'primary', environment: 'stage' },
      }),
    ).toThrow('disagrees with project.deployment');
  });

  test('buildReleaseArtifact refuses artifact roots that are, reach or contain the project before rm -rf', async () => {
    const workspace = await tempRoot('artifact-root-safety-');
    const root = path.join(workspace, 'project');
    const victim = path.join(workspace, 'victim');
    const keepFile = path.join(workspace, 'keep.txt');
    const victimFile = path.join(victim, 'important.txt');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(victim, { recursive: true });
    await writeFile(path.join(root, '.gitignore'), '.release-artifacts\n');
    await writeFile(
      path.join(root, 'scripts/release/runner.ts'),
      'export const ok = 1;\n',
    );
    await writeFile(path.join(root, 'src/app.ts'), 'export const app = 1;\n');
    await writeFile(keepFile, 'do-not-delete\n');
    await writeFile(victimFile, 'do-not-delete-victim\n');
    await git(root, 'init', '-b', 'main');
    await git(root, 'config', 'user.email', 'runner@example.com');
    await git(root, 'config', 'user.name', 'Runner Test');
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'init');

    const baseConfig = releaseDeployConfigOf({ managedApplicationRelease }, root);

    /* Direct ancestor of projectRoot is refused before cleaning. */
    await expect(
      buildReleaseArtifact({ ...baseConfig, artifactRoot: workspace }),
    ).rejects.toThrow('cannot be the project root or an ancestor of it');
    expect(await readFile(keepFile, 'utf8')).toBe('do-not-delete\n');

    /* Symlink ancestor inside projectRoot pointing outside is refused before cleaning. */
    await mkdir(path.join(root, '.release-artifacts'), { recursive: true });
    await symlink(victim, path.join(root, '.release-artifacts', 'deployments'));
    await expect(
      buildReleaseArtifact({
        ...baseConfig,
        artifactRoot: path.join(root, '.release-artifacts', 'deployments', 'stage'),
      }),
    ).rejects.toThrow('symbolic link');
    expect(await readFile(victimFile, 'utf8')).toBe('do-not-delete-victim\n');

    /*
     * A directory below a link that leads elsewhere outside the project is the directory the
     * operator named (the system temporary directory of a Mac is such a link): the artifact is
     * built there, and nothing beside it is touched.
     */
    const linkedOutsideParent = path.join(workspace, 'linked-outside');
    await symlink(victim, linkedOutsideParent);
    await buildReleaseArtifact({
      ...baseConfig,
      artifactRoot: path.join(linkedOutsideParent, 'sub'),
    });
    expect(await Bun.file(path.join(victim, 'sub', 'release-runner.js')).exists()).toBe(
      true,
    );
    expect(await readFile(victimFile, 'utf8')).toBe('do-not-delete-victim\n');

    /* Symlink outside projectRoot pointing into an unignored project directory is refused. */
    const linkedIntoProject = path.join(workspace, 'linked-src');
    await symlink(path.join(root, 'src'), linkedIntoProject);
    await expect(
      buildReleaseArtifact({ ...baseConfig, artifactRoot: linkedIntoProject }),
    ).rejects.toThrow('symbolic link');
    expect(await readFile(path.join(root, 'src/app.ts'), 'utf8')).toBe(
      'export const app = 1;\n',
    );

    /* Symlink pointing to an ancestor of projectRoot is refused. */
    const linkedToAncestor = path.join(workspace, 'linked-ancestor');
    await symlink(workspace, linkedToAncestor);
    await expect(
      buildReleaseArtifact({ ...baseConfig, artifactRoot: linkedToAncestor }),
    ).rejects.toThrow('symbolic link');
    expect(await readFile(keepFile, 'utf8')).toBe('do-not-delete\n');
  }, 60_000);
});
