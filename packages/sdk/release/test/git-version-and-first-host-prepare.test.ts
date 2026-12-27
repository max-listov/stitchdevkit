import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  ambientEnvironmentWith,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../src/command.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { deployLockFile } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { preflightEngineProductRelease } from '../src/engine/product-release.ts';
import { fetchReleaseSource } from '../src/engine/stages/fetch-source.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import type { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  inspectManagedApplicationFirstHost,
  runManagedApplicationFirstHostCommand,
} from '../src/managed-application/managed-application-first-host.ts';
import type { AccountCommand } from '../src/node/first-host-accounts.ts';
import { prepareFirstHostNode } from '../src/node/first-host-prepare.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';
import { runStaticSiteFirstHostCommand } from '../src/static-site/static-site-first-host.ts';
import {
  inspectStaticSiteHost,
  StaticSiteHostReadinessSchema,
} from '../src/static-site/static-site-host-readiness.ts';
import {
  describeExecutionCapability,
  describeNodeExecutionCapability,
  type ExecutionHost,
  readExecutionCapability,
  readNodeExecutionCapability,
} from '../src/system/execution-capability.ts';
import {
  inspectGitVersionOutput,
  MINIMUM_GIT_VERSION,
  parseGitVersion,
  resolveGitCapability,
} from '../src/system/git-version.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
  boundStaticSiteRelease,
} from './fixtures/bound-release-project.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import { staticSiteFixture } from './fixtures/static-site.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';
import { createReleaseFixture } from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

const tempRoot = temporaryRoots();

function fakeAppsOperator(): Pick<
  ReturnType<typeof createHostAppsOperator>,
  'snapshot' | 'eventEvidence' | 'pendingRestartIntents' | 'releasesOfAnotherIdentity'
> {
  return {
    snapshot: async () =>
      HostAppsSnapshotSchema.parse({
        schema: 'host-apps-snapshot/v4',
        outcome: 'ok',
        capturedAt: '2026-12-01T10:00:00.000Z',
        catalogRevision: 1,
        revisionSha256: 'a'.repeat(64),
        rows: [],
        errors: [],
      }),
    eventEvidence: async () => ({ status: 'ok', events: [] }),
    pendingRestartIntents: async () => [],
    releasesOfAnotherIdentity: async () => [],
  };
}

function managedAppDeclaration(
  runtimeRoot: string,
  environmentFile: string,
): BoundManagedApplicationReleaseInput['application'] {
  return {
    schema: 'managed-application-release/v1',
    id: 'sample-app',
    packageRoot: '.',
    entrypoint: 'build-output',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: ['RUNTIME_DATA_ROOT'],
    stateExporter: 'stitchkit-application-snapshot/v1',
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles: [],
    runtime: {
      runtimeRoot,
      environmentFile,
      launcher: process.execPath,
      user: 'root',
      group: 'root',
    },
  };
}

function sampleProductRelease(registryFile: string) {
  return {
    unit: ReleaseUnitSchema.parse({
      id: 'sample-app',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['scripts', 'bun.lock'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
    }),
    target: 'linux-x64',
    registryFile,
  };
}

describe('minimum git version across explain, first-host and apps doctor', () => {
  test('parses git versions and enforces MINIMUM_GIT_VERSION (2.36.0)', () => {
    expect(MINIMUM_GIT_VERSION).toBe('2.36.0');
    expect(parseGitVersion('git version 2.34.1')).toEqual({
      major: 2,
      minor: 34,
      patch: 1,
      raw: '2.34.1',
    });
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')?.raw).toBe('2.39.5');

    const old = inspectGitVersionOutput('git version 2.34.1');
    expect(old).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
      found: '2.34.1',
      minimum: '2.36.0',
    });
    if (old.status === 'refused') {
      expect(old.detail).toContain('2.34.1');
      expect(old.detail).toContain('2.36.0');
    }

    expect(inspectGitVersionOutput('git version 2.36.0')).toEqual({
      status: 'supported',
      version: '2.36.0',
      minimum: '2.36.0',
    });
    expect(inspectGitVersionOutput(null)).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unavailable',
      found: null,
      minimum: '2.36.0',
    });
  });

  test('explain and node execution capability refuse git below minimum with both versions', async () => {
    const fixture = await createReleaseFixture();
    const linuxHost: ExecutionHost = {
      platform: 'linux',
      arch: 'x64',
      runtimeVersion: `bun-${Bun.version}`,
    };
    const project = {
      ...fixture.project,
      buildMode: 'portable-artifact',
    } satisfies typeof fixture.project;
    const capability = describeExecutionCapability({
      project,
      host: linuxHost,
      nodeBuildPolicy: true,
      gitVersion: 'git version 2.34.1',
    });
    expect(capability.git).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
      found: '2.34.1',
      minimum: '2.36.0',
    });
    expect(capability.sourceBuild).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
    });
    expect(capability.artifactDelivery).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
    });

    const explained = JSON.parse(explainReleaseProject(project, capability));
    expect(explained.executionCapability.git.found).toBe('2.34.1');
    expect(explained.executionCapability.git.minimum).toBe('2.36.0');

    const readCap = await readExecutionCapability({
      project,
      host: linuxHost,
      gitVersion: 'git version 2.34.1',
    });
    expect(readCap.git.status).toBe('refused');

    const nodeCap = describeNodeExecutionCapability({
      host: linuxHost,
      nodeBuildPolicy: true,
      gitVersion: 'git version 2.34.1',
    });
    expect(nodeCap.git).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
      found: '2.34.1',
      minimum: '2.36.0',
    });
  });

  test('first-host (managed application and static site) and apps doctor refuse git below minimum', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: managedAppDeclaration(fixture.runtimeRoot, fixture.environmentFile),
      project: {
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      readiness: { async verify() {} },
    });

    const managedReadiness = await inspectManagedApplicationFirstHost({
      release,
      driver: {
        observePath: async (target) => ({
          kind: target === fixture.environmentFile ? 'file' : 'directory',
          symbolicLink: false,
        }),
        executable: async () => true,
        bareRepository: async () => 'bare',
        gitVersion: async () => 'git version 2.34.1',
      },
    });
    expect(managedReadiness.status).toBe('conflicting');
    const managedGitCheck = managedReadiness.checks.find(
      (check) => check.id === 'git-version',
    );
    expect(managedGitCheck).toMatchObject({ status: 'conflicting' });
    expect(managedGitCheck?.detail).toContain('git-version-unsupported');
    expect(managedGitCheck?.detail).toContain('2.34.1');
    expect(managedGitCheck?.detail).toContain('2.36.0');

    const siteRoot = await tempRoot('devkit-site-git-old-');
    const runSiteReadinessWithGit = async (label: string, gitVersionLine: string) => {
      const caseRoot = path.join(siteRoot, label);
      const fakeBin = path.join(caseRoot, 'bin');
      const fakeGit = path.join(fakeBin, 'git');
      await mkdir(fakeBin, { recursive: true });
      await writeFile(fakeGit, `#!/bin/sh\necho ${JSON.stringify(gitVersionLine)}\n`);
      await chmod(fakeGit, 0o755);
      const probeScript = path.join(caseRoot, 'site-readiness-probe.ts');
      const siteReleaseModule = path.resolve(
        import.meta.dir,
        '../src/static-site/static-site-release.ts',
      );
      const siteReadinessModule = path.resolve(
        import.meta.dir,
        '../src/static-site/static-site-host-readiness.ts',
      );
      await writeFile(
        probeScript,
        [
          `import path from 'node:path';`,
          `import { defineStaticSiteRelease } from ${JSON.stringify(siteReleaseModule)};`,
          `import { inspectStaticSiteHost } from ${JSON.stringify(siteReadinessModule)};`,
          `process.execPath = ${JSON.stringify(path.join(fakeBin, 'bun'))};`,
          `const runtimeRoot = ${JSON.stringify(path.join(caseRoot, 'runtime'))};`,
          'const siteRelease = defineStaticSiteRelease({',
          '  site: {',
          `    id: 'sample-site',`,
          `    inputs: ['src/**', 'package.json', 'bun.lock'],`,
          `    scripts: { build: 'build' },`,
          `    gate: { schemaVersion: 1, commands: ['bun run check'] },`,
          `    serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },`,
          `    verification: { domain: 'sample.invalid', pages: ['/'] },`,
          '  },',
          `  project: { branch: 'main' },`,
          '});',
          /* The host's readiness reads the node's paths, so the project is the one bound to them. */
          'const readiness = await inspectStaticSiteHost({',
          `  project: { ...siteRelease.project, sshHost: 'node.invalid', runtimeRoot, repositoryRoot: path.join(runtimeRoot, 'repo.git'), environmentFile: path.join(runtimeRoot, 'environment') },`,
          `  domains: ['sample.invalid'],`,
          `  profileFile: path.join(runtimeRoot, 'profile.json'),`,
          '  surface: {',
          '    ownership: { includeRoot: null, exposureAddresses: {}, domainPolicies: [] },',
          `    driver: { effectiveConfig: async () => ({ status: 'ok', text: '' }) },`,
          '  },',
          '});',
          'console.log(JSON.stringify(readiness));',
        ].join('\n'),
      );
      const child = await runFiniteCommand({
        argv: [process.execPath, probeScript],
        cwd: caseRoot,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 64 * 1024 } },
        timeoutMs: 30_000,
      });
      requireExitZero(child, `static-site readiness git probe (${label})`);
      return StaticSiteHostReadinessSchema.parse(
        JSON.parse(commandText(child, 'stdout', { trim: true, invalid: 'replace' })),
      );
    };

    const siteReadiness = await runSiteReadinessWithGit('old', 'git version 2.34.1');
    expect(siteReadiness.status).toBe('conflicting');
    const siteGitCheck = siteReadiness.checks.find((check) => check.id === 'git-version');
    expect(siteGitCheck?.status).toBe('conflicting');
    expect(siteGitCheck?.detail).toContain('git-version-unsupported');
    expect(siteGitCheck?.detail).toContain('2.34.1');
    expect(siteGitCheck?.detail).toContain('2.36.0');

    const siteHealthyReadiness = await runSiteReadinessWithGit(
      'supported',
      'git version 2.43.0',
    );
    const siteHealthyGitCheck = siteHealthyReadiness.checks.find(
      (check) => check.id === 'git-version',
    );
    expect(siteHealthyGitCheck).toMatchObject({ status: 'ready', remediation: null });
    expect(siteHealthyGitCheck?.detail).toContain('2.43.0');

    const hostSiteRelease = boundStaticSiteRelease({
      site: {
        id: 'sample-site',
        inputs: ['src/**', 'package.json', 'bun.lock'],
        scripts: { build: 'build' },
        gate: { schemaVersion: 1, commands: ['bun run check'] },
        serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
        verification: { domain: 'sample.invalid', pages: ['/'] },
      },
      project: {
        branch: 'main',
        sshHost: 'node.invalid',
        runtimeRoot: path.join(siteRoot, 'host-runtime'),
      },
    });
    const hostSiteReadiness = await inspectStaticSiteHost({
      project: hostSiteRelease.project,
      domains: ['sample.invalid'],
      profileFile: path.join(siteRoot, 'host-profile.json'),
      surface: {
        ownership: { includeRoot: null, exposureAddresses: {}, domainPolicies: [] },
        driver: { effectiveConfig: async () => ({ status: 'ok', text: '' }) },
      },
    });
    expect(
      hostSiteReadiness.checks.find((check) => check.id === 'git-version')?.status,
    ).toBe('ready');

    const degradedDoctor = await hostAppsDoctor(fakeAppsOperator(), {
      gitVersion: async () => 'git version 2.34.1',
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
    });
    expect(degradedDoctor.status).toBe('degraded');
    expect(degradedDoctor.git).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unsupported',
      found: '2.34.1',
      minimum: '2.36.0',
    });

    const healthyDoctor = await hostAppsDoctor(fakeAppsOperator(), {
      gitVersion: async () => 'git version 2.43.0',
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
    });
    expect(healthyDoctor.status).toBe('ok');
    expect(healthyDoctor.git).toEqual({
      status: 'supported',
      version: '2.43.0',
      minimum: '2.36.0',
    });
  });

  test('omitted gitVersion reports unknown instead of fabricating supported 2.36.0', async () => {
    const fixture = await createReleaseFixture();
    const linuxHost: ExecutionHost = {
      platform: 'linux',
      arch: 'x64',
      runtimeVersion: `bun-${Bun.version}`,
    };

    /* Negative control: omitted gitVersion must never report supported or fabricate 2.36.0. */
    expect(resolveGitCapability(undefined)).toMatchObject({
      status: 'unknown',
      minimum: MINIMUM_GIT_VERSION,
    });
    const described = describeExecutionCapability({
      project: fixture.project,
      host: linuxHost,
      nodeBuildPolicy: true,
    });
    expect(described.git).toMatchObject({
      status: 'unknown',
      minimum: MINIMUM_GIT_VERSION,
    });
    expect('version' in described.git).toBe(false);

    const nodeDescribed = describeNodeExecutionCapability({
      host: linuxHost,
      nodeBuildPolicy: true,
    });
    expect(nodeDescribed.git).toMatchObject({
      status: 'unknown',
      minimum: MINIMUM_GIT_VERSION,
    });
    expect('version' in nodeDescribed.git).toBe(false);

    /* Explicit null means probing failed and stays refused (git-version-unavailable). */
    const unavailable = describeExecutionCapability({
      project: fixture.project,
      host: linuxHost,
      nodeBuildPolicy: true,
      gitVersion: null,
    });
    expect(unavailable.git).toMatchObject({
      status: 'refused',
      refusal: 'git-version-unavailable',
      found: null,
      minimum: MINIMUM_GIT_VERSION,
    });

    /* Positive control: explicit valid version and live host readers report supported, not unknown. */
    const supported = describeExecutionCapability({
      project: fixture.project,
      host: linuxHost,
      nodeBuildPolicy: true,
      gitVersion: 'git version 2.43.0',
    });
    expect(supported.git).toEqual({
      status: 'supported',
      version: '2.43.0',
      minimum: MINIMUM_GIT_VERSION,
    });

    const liveProjectCap = await readExecutionCapability({
      project: fixture.project,
      host: linuxHost,
    });
    expect(liveProjectCap.git.status).not.toBe('unknown');

    const liveNodeCap = await readNodeExecutionCapability({ host: linuxHost });
    expect(liveNodeCap.git.status).not.toBe('unknown');
  });

  test('readGitVersionOutput uses bounded-system PATH rather than ambient PATH', async () => {
    const workRoot = await tempRoot('devkit-git-bounded-path-');
    const decoyBin = path.join(workRoot, 'decoy-bin');
    const decoyGit = path.join(decoyBin, 'git');
    await mkdir(decoyBin, { recursive: true });
    await writeFile(decoyGit, '#!/bin/sh\necho "git version 2.1.0-ambient-decoy"\n');
    await chmod(decoyGit, 0o755);

    const modulePath = path.resolve(import.meta.dir, '../src/system/git-version.ts');
    const commandModulePath = path.resolve(import.meta.dir, '../src/engine/command.ts');
    const probeScript = path.join(workRoot, 'probe.ts');
    await writeFile(
      probeScript,
      [
        `import { readGitVersionOutput } from ${JSON.stringify(modulePath)};`,
        `import { commandEnvironment } from ${JSON.stringify(commandModulePath)};`,
        `import { commandText, declaredEnvironment, runFiniteCommand } from ${JSON.stringify(path.resolve(import.meta.dir, '../../src/index.ts'))};`,
        'const ambientRes = await runFiniteCommand({',
        `  argv: ['git', '--version'],`,
        '  cwd: process.cwd(),',
        `  environment: 'ambient',`,
        `  descendants: 'terminate-after-leader',`,
        '  output: { capture: { maxBytes: 4096 } },',
        '  timeoutMs: 10_000,',
        '});',
        `const bounded = commandEnvironment({ pathPolicy: 'bounded-system' });`,
        'const boundedRes = await runFiniteCommand({',
        `  argv: ['git', '--version'],`,
        '  cwd: process.cwd(),',
        '  environment: declaredEnvironment(bounded),',
        `  descendants: 'terminate-after-leader',`,
        '  output: { capture: { maxBytes: 4096 } },',
        '  timeoutMs: 10_000,',
        '});',
        'const probed = await readGitVersionOutput();',
        `process.execPath = ${JSON.stringify(path.join(decoyBin, 'bun'))};`,
        'const boundedBin = await readGitVersionOutput();',
        'console.log(JSON.stringify({',
        `  ambient: commandText(ambientRes, 'stdout', { trim: true, invalid: 'replace' }),`,
        `  bounded: commandText(boundedRes, 'stdout', { trim: true, invalid: 'replace' }),`,
        '  probed,',
        '  boundedBin,',
        '}));',
      ].join('\n'),
    );

    const child = await runFiniteCommand({
      argv: [process.execPath, probeScript],
      cwd: workRoot,
      environment: ambientEnvironmentWith({
        PATH: `${decoyBin}${path.delimiter}${Bun.env.PATH ?? ''}`,
      }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 } },
      timeoutMs: 30_000,
    });
    requireExitZero(child, 'git version bounded PATH probe');
    const observed = z
      .strictObject({
        ambient: z.string(),
        bounded: z.string(),
        probed: z.string().nullable(),
        boundedBin: z.string().nullable(),
      })
      .parse(
        JSON.parse(commandText(child, 'stdout', { trim: true, invalid: 'replace' })),
      );

    /* Negative control: ambient PATH really resolved the decoy git. */
    expect(observed.ambient).toBe('git version 2.1.0-ambient-decoy');
    /* Positive control: readGitVersionOutput ignores the ambient decoy and matches bounded-system git. */
    expect(observed.probed).toBe(observed.bounded);
    expect(observed.probed).not.toBe('git version 2.1.0-ambient-decoy');
    /* Bounded bin control: once decoyBin is on boundedEngineCommandPath(), readGitVersionOutput() reads it. */
    expect(observed.boundedBin).toBe('git version 2.1.0-ambient-decoy');
  });
});

describe('idempotent first-host node preparation', () => {
  test('creates bare repository and empty product registry once, repeats cleanly and unblocks prepare', async () => {
    const fixture = await manifestReleaseFixture();
    const releaseFixture = await createReleaseFixture();
    const emptyNodeRoot = await tempRoot('devkit-empty-node-');
    const runtimeRoot = path.join(emptyNodeRoot, 'srv/sample');
    const repositoryRoot = path.join(runtimeRoot, 'repo.git');
    const registryFile = path.join(runtimeRoot, 'state/product-releases.json');
    const environmentFile = path.join(emptyNodeRoot, 'etc/sample.env');
    await mkdir(path.dirname(environmentFile), { recursive: true });
    await writeFile(environmentFile, 'NODE_ENV=production\n', { mode: 0o600 });

    const productRelease = sampleProductRelease(registryFile);
    const release = boundManagedApplicationRelease({
      application: managedAppDeclaration(runtimeRoot, environmentFile),
      project: {
        ...releaseFixture.project,
        repositoryRoot,
        productRelease,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      readiness: { async verify() {} },
    });

    /* Before preparation, both repository and product registry are missing. */
    const before = await inspectManagedApplicationFirstHost({ release });
    expect(before.checks.find((check) => check.id === 'repository')?.status).toBe(
      'missing',
    );
    expect(
      before.checks.find((check) => check.id === 'product-release-registry')?.status,
    ).toBe('missing');

    /* One idempotent preparation step creates bare repository and empty registry. */
    const printed: string[] = [];
    const first = await runManagedApplicationFirstHostCommand({
      release,
      args: ['--prepare'],
      write: (line) => printed.push(line),
    });
    expect(first.preparation).toEqual({
      schema: 'first-host-prepare/v1',
      projectId: release.project.id,
      runtimeRoot: { path: path.resolve(runtimeRoot), status: 'created' },
      stateRoot: { path: path.resolve(runtimeRoot, 'state'), status: 'created' },
      repository: {
        path: path.resolve(repositoryRoot),
        branch: release.project.branch,
        status: 'created',
      },
      productReleaseRegistry: {
        path: path.resolve(registryFile),
        status: 'created',
      },
      accounts: [{ user: 'root', group: 'root', status: 'unchanged' }],
    });
    expect(first.checks.find((check) => check.id === 'repository')?.status).toBe('ready');
    expect(
      first.checks.find((check) => check.id === 'product-release-registry')?.status,
    ).toBe('ready');
    expect(printed).toHaveLength(1);

    /* A node that never saw the application gets the account its unit runs as, and once. */
    const asked: string[] = [];
    const held = new Set<string>();
    const accountCommand: AccountCommand = async (argv) => {
      asked.push(argv.join(' '));
      if (argv[0] !== 'getent') held.add(argv[0] === 'useradd' ? 'passwd' : 'group');
      return {
        exitCode: argv[0] !== 'getent' || held.has(argv[1] ?? '') ? 0 : 2,
        stderr: '',
      };
    };
    const provisioned = await prepareFirstHostNode({
      project: release.project,
      accountCommand,
    });
    expect(provisioned.accounts[0]?.status).toBe('created');
    expect(asked).toEqual([
      'getent group root',
      'getent passwd root',
      'groupadd --system root',
      'useradd --system --no-create-home --home-dir / --shell /usr/sbin/nologin --gid root root',
    ]);
    asked.length = 0;
    const repeated = await prepareFirstHostNode({
      project: release.project,
      accountCommand,
    });
    expect(repeated.accounts[0]?.status).toBe('unchanged');
    expect(asked).toEqual(['getent group root', 'getent passwd root']);
    /* A user database that does not answer is not a node without the account. */
    await expect(
      prepareFirstHostNode({
        project: release.project,
        accountCommand: async () => ({ exitCode: 1, stderr: 'no answer' }),
      }),
    ).rejects.toThrow('first-host-account-unread: getent group root exited 1: no answer');
    await expect(
      prepareFirstHostNode({
        project: release.project,
        accountCommand: async ([command]) => ({
          exitCode: command === 'getent' ? 2 : 10,
          stderr: 'Permission denied.',
        }),
      }),
    ).rejects.toThrow('`groupadd --system root` exited 10: Permission denied.');

    const registryBytesBefore = await readFile(registryFile, 'utf8');

    /* Second run changes nothing. */
    const second = await prepareFirstHostNode({ project: release.project });
    expect(second.runtimeRoot.status).toBe('unchanged');
    expect(second.stateRoot.status).toBe('unchanged');
    expect(second.repository.status).toBe('unchanged');
    expect(second.productReleaseRegistry?.status).toBe('unchanged');
    expect(await readFile(registryFile, 'utf8')).toBe(registryBytesBefore);

    /* Deliver a tagged product release bundle and run prepare without missing-repo or missing-registry errors. */
    const packageJson = await Bun.file(
      path.join(fixture.publisherRoot, 'package.json'),
    ).json();
    await Bun.write(
      path.join(fixture.publisherRoot, 'package.json'),
      JSON.stringify({
        ...packageJson,
        version: '0.1.0',
        release: { kind: 'minor', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(fixture.publisherRoot, 'CHANGELOG.md'),
      '## 0.1.0\n\nInitial release.\n',
    );
    await git(fixture.publisherRoot, 'add', 'package.json', 'CHANGELOG.md');
    await git(fixture.publisherRoot, 'commit', '-m', 'release 0.1.0');
    await git(fixture.publisherRoot, 'tag', 'v0.1.0');
    const sha = (await git(fixture.publisherRoot, 'rev-parse', 'HEAD')).trim();
    const bundleFile = path.join(emptyNodeRoot, 'source.bundle');
    await git(
      fixture.publisherRoot,
      'bundle',
      'create',
      bundleFile,
      'refs/heads/main',
      'refs/tags/v0.1.0',
    );
    const preparedProject = {
      ...fixture.project,
      runtimeRoot,
      repositoryRoot,
      environmentFile,
      productRelease,
    };
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      sha,
      project: preparedProject,
      sourceBundle: bundleFile,
    });
    await fetchReleaseSource(options);
    await preflightEngineProductRelease(options);
    await prepareRelease(options);
  }, 120_000);

  test('refuses conflicting non-bare repository, corrupt registry, or old git', async () => {
    const fixture = await createReleaseFixture();
    const conflictRoot = await tempRoot('devkit-first-host-conflict-');
    const registryFile = path.join(conflictRoot, 'runtime/state/product-releases.json');
    const project = {
      ...fixture.project,
      runtimeRoot: path.join(conflictRoot, 'runtime'),
      repositoryRoot: path.join(conflictRoot, 'runtime/repo.git'),
      productRelease: sampleProductRelease(registryFile),
    };

    await expect(
      prepareFirstHostNode({
        project,
        gitVersion: async () => 'git version 2.34.1',
      }),
    ).rejects.toThrow(/git-version-unsupported:.*2\.34\.1.*2\.36\.0/);

    await mkdir(project.repositoryRoot, { recursive: true });
    await expect(prepareFirstHostNode({ project })).rejects.toThrow(
      /first-host-repository-conflict/,
    );

    const corruptRoot = await tempRoot('devkit-first-host-corrupt-registry-');
    const corruptRegistryFile = path.join(
      corruptRoot,
      'runtime/state/product-releases.json',
    );
    const corruptProject = {
      ...project,
      runtimeRoot: path.join(corruptRoot, 'runtime'),
      repositoryRoot: path.join(corruptRoot, 'runtime/repo.git'),
      productRelease: sampleProductRelease(corruptRegistryFile),
    };
    await mkdir(path.dirname(corruptRegistryFile), { recursive: true });
    await writeFile(corruptRegistryFile, 'not-json\n');
    await expect(prepareFirstHostNode({ project: corruptProject })).rejects.toThrow(
      /first-host-product-registry-conflict/,
    );
  });

  test('static-site first-host --prepare takes the deployment lock so it cannot race an active release', async () => {
    const site = await staticSiteFixture({
      sites: [{ domain: 'sample.invalid', environment: 'production', target: 'site' }],
    });
    const workRoot = await tempRoot('devkit-site-first-host-lock-');
    const runtimeRoot = path.join(workRoot, 'srv/site');
    const repositoryRoot = path.join(runtimeRoot, 'repo.git');
    const runnerEntrypoint = path.join(
      site.fixture.publisherRoot,
      'scripts/stub-runner.ts',
    );
    await mkdir(path.dirname(runnerEntrypoint), { recursive: true });

    await writeFile(
      runnerEntrypoint,
      [
        `import { mkdirSync } from 'node:fs';`,
        'const args = process.argv.slice(2);',
        'const cmd = args[0];',
        `if (cmd === 'lock-file') {`,
        `  process.stdout.write(${JSON.stringify(`${deployLockFile(runtimeRoot)}\n`)});`,
        `} else if (cmd === 'lock-wait-seconds') {`,
        `  process.stdout.write('1\\n');`,
        `} else if (cmd === 'launcher-settings') {`,
        `  process.stdout.write(${JSON.stringify(`${deployLockFile(runtimeRoot)}\n1\n${runtimeRoot}\n`)});`,
        `} else if (cmd === 'prepare-first-host') {`,
        `  mkdirSync(${JSON.stringify(repositoryRoot)}, { recursive: true });`,
        `  console.log(JSON.stringify({ schema: 'first-host-prepare/v1', status: 'ok' }));`,
        `} else if (cmd === 'site-readiness') {`,
        '  console.log(JSON.stringify({',
        `    schema: 'static-site-host-readiness/v1',`,
        `    siteId: ${JSON.stringify(site.project.id)},`,
        `    status: 'ready',`,
        `    checkedAt: '2026-12-01T10:00:00.000Z',`,
        `    checks: [{ id: 'repository', status: 'ready', detail: 'ok', remediation: null }],`,
        '  }));',
        '} else {',
        `  console.error('unexpected command: ' + String(cmd));`,
        '  process.exit(2);',
        '}',
        '',
      ].join('\n'),
    );

    const ssh = path.join(workRoot, 'ssh');
    await writeFile(ssh, openSshStandIn('shift\neval "$@"'));
    const scp = path.join(workRoot, 'scp');
    await writeFile(
      scp,
      [
        `#!${process.execPath}`,
        `import { cpSync } from 'node:fs';`,
        `import path from 'node:path';`,
        'const given = process.argv.slice(2);',
        `while (given[0] === '-o') given.splice(0, 2);`,
        `const args = given.filter((arg) => arg !== '-r' && arg !== '--');`,
        `const rawDest = args.pop() ?? '';`,
        `const dest = rawDest.includes(':') ? rawDest.slice(rawDest.indexOf(':') + 1) : rawDest;`,
        'for (const src of args) {',
        '  cpSync(src, path.join(dest, path.basename(src)), { recursive: true });',
        '}',
        '',
      ].join('\n'),
    );
    await chmod(ssh, 0o755);
    await chmod(scp, 0o755);

    const config = defineReleaseDeployConfig({
      project: {
        ...site.project,
        runtimeRoot,
        repositoryRoot,
        lockWaitSeconds: 1,
      },
      projectRoot: site.fixture.publisherRoot,
      artifactRoot: path.join(workRoot, 'artifact'),
      runnerEntrypoint,
    });

    /* Negative control: while a release holds .deploy.lock, --prepare blocks and fails without mutating repositoryRoot. */
    await withKernelFileLock(deployLockFile(runtimeRoot), async () => {
      await expect(
        runStaticSiteFirstHostCommand({
          config,
          args: ['--prepare'],
          executables: { ssh, scp },
          write: () => {},
        }),
      ).rejects.toThrow(/first-host-prepare-failed/);
      expect(await Bun.file(repositoryRoot).exists()).toBe(false);

      /* Read-only inspection without --prepare still runs with lock: false while a release holds the lock. */
      const readOnly = await runStaticSiteFirstHostCommand({
        config,
        args: [],
        executables: { ssh, scp },
        write: () => {},
      });
      expect(readOnly.checks.find((check) => check.id === 'repository')?.status).toBe(
        'ready',
      );
    });

    /* Positive control: once .deploy.lock is released, --prepare acquires it, prepares the node, and completes. */
    const prepared = await runStaticSiteFirstHostCommand({
      config,
      args: ['--prepare'],
      executables: { ssh, scp },
      write: () => {},
    });
    expect(prepared.checks.find((check) => check.id === 'repository')?.status).toBe(
      'ready',
    );
    const statRepo = await Bun.file(repositoryRoot).stat();
    expect(statRepo.isDirectory()).toBe(true);

    /* A node that is this machine is asked here: neither ssh nor scp is started. */
    const absent = path.join(workRoot, 'absent');
    const repositoryHere = path.join(workRoot, 'here/repo.git');
    const here = await runStaticSiteFirstHostCommand({
      config: {
        ...config,
        project: { ...config.project, repositoryRoot: repositoryHere },
      },
      thisNode: {
        profileFile: path.join(workRoot, 'profile.json'),
        surface: {
          ownership: { includeRoot: null, exposureAddresses: {}, domainPolicies: [] },
          driver: {
            effectiveConfig: async () => ({
              status: 'ok',
              text: '# configuration file /etc/nginx/nginx.conf:\nhttp { }\n',
            }),
          },
        },
      },
      args: ['--prepare'],
      executables: { ssh: absent, scp: absent },
      write: () => {},
    });
    expect(here.checks.find((check) => check.id === 'repository')?.status).toBe('ready');
    expect(await Bun.file(path.join(repositoryHere, 'HEAD')).exists()).toBe(true);
  }, 120_000);

  test('managed-application local first-host --prepare takes the deployment lock so it cannot race an active release', async () => {
    const releaseFixture = await createReleaseFixture();
    const workRoot = await tempRoot('devkit-managed-first-host-lock-');
    const runtimeRoot = path.join(workRoot, 'srv/sample');
    const repositoryRoot = path.join(runtimeRoot, 'repo.git');
    const environmentFile = path.join(workRoot, 'etc/sample.env');
    await mkdir(path.dirname(environmentFile), { recursive: true });
    await writeFile(environmentFile, 'NODE_ENV=production\n', { mode: 0o600 });

    const release = boundManagedApplicationRelease({
      application: managedAppDeclaration(runtimeRoot, environmentFile),
      project: {
        ...releaseFixture.project,
        repositoryRoot,
        lockWaitSeconds: 1,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      readiness: { async verify() {} },
    });

    /* Negative control: while a release holds .deploy.lock, --prepare blocks until timeout without creating repositoryRoot. */
    await withKernelFileLock(deployLockFile(runtimeRoot), async () => {
      await expect(
        runManagedApplicationFirstHostCommand({
          release,
          args: ['--prepare'],
          write: () => {},
        }),
      ).rejects.toThrow(/kernel-file-lock-timeout: \.deploy\.lock/);
      expect(await Bun.file(repositoryRoot).exists()).toBe(false);

      /* Read-only inspection without --prepare still succeeds while .deploy.lock is held. */
      const readOnly = await runManagedApplicationFirstHostCommand({
        release,
        args: [],
        write: () => {},
      });
      expect(readOnly.checks.find((check) => check.id === 'repository')?.status).toBe(
        'missing',
      );
    });

    /* Positive control: once .deploy.lock is released, --prepare acquires it and provisions the bare repository. */
    const prepared = await runManagedApplicationFirstHostCommand({
      release,
      args: ['--prepare'],
      write: () => {},
    });
    expect(prepared.preparation?.repository.status).toBe('created');
    expect(prepared.checks.find((check) => check.id === 'repository')?.status).toBe(
      'ready',
    );
  });
});
