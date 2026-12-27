import { expect, test } from 'bun:test';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { createBunRuntimeAdapter } from '../src/adapters/bun-runtime.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../src/contract/observation.ts';
import {
  bindReleaseProject,
  defineReleaseProject,
  reachableReleaseProject,
} from '../src/contract/project.ts';
import { isReleaseRefusal } from '../src/contract/release-refusal.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { sshRetiredHandoffTarget } from '../src/deployment/project-retired-handoff.ts';
import {
  DeploymentBindingSchema,
  deploymentBindingRelativePath,
} from '../src/node/policy/deployment-binding-contract.ts';
import {
  executeEveryReleaseGate,
  executeReleaseGates,
} from '../src/plan/gate-execution.ts';
import {
  ReleaseNodeBindingRefusal,
  readDeploymentBinding,
  runBindCommand,
} from '../src/release/project-node-binding.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

const tempRoot = temporaryRoots();
const DEPLOYMENT: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'> = {
  deploymentId: 'primary',
  environment: 'production',
};
const RETIRED_SHA = 'a'.repeat(40);
const RECEIPT_DIGEST = 'b'.repeat(64);
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');

function boundFixtureProject(options: { withDeployment?: boolean } = {}) {
  return defineReleaseProject({
    id: 'bound-gate-fixture',
    branch: 'main',
    ...(options.withDeployment === false ? {} : { deployment: DEPLOYMENT }),
    sshAgent: 'none',
    githubWorkflow: 'deploy.yml',
    environmentLink: '.env',
    verificationReportFile: 'runtime/last-release-verification.json',
    attemptReportFile: 'runtime/last-release-attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
    stateDirectories: ['runtime', 'logs'],
    retainedReleases: 2,
    lockWaitSeconds: 60,
    runtime: createBunRuntimeAdapter({
      packageFile: 'package.json',
      lockfile: 'bun.lock',
    }),
    processSupervisor: createSystemdSupervisor({
      processes: {
        'bound-worker': { unit: 'bound-worker.service' },
      },
    }),
    commands: {
      gates: { executable: process.execPath, args: ['scripts/check-handoff.ts'] },
      install: { executable: 'bun', args: ['-e', '0'] },
      build: { executable: 'bun', args: ['-e', '0'] },
      preflight: { executable: 'bun', args: ['-e', '0'] },
    },
    candidate: { ttlSeconds: 3600, identityFiles: ['package.json', 'bun.lock'] },
    impact: { ignoredPaths: ['README.md'] },
    runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
    processes: [
      {
        name: 'bound-worker',
        cwd: '.',
        executable: 'src/index.ts',
        outputs: ['src'],
        stateRootEnv: [],
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
    probes: [],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
}

async function prepareGateFixture(options: { status?: 'retired' | 'active' } = {}) {
  const root = await realpath(await tempRoot('bound-handoff-gate-'));
  const targetRoot = path.join(root, 'node-root');
  const projectRoot = path.join(root, 'project');
  const binDir = path.join(root, 'bin');
  const callsFile = path.join(root, 'ssh-calls.log');
  const seenFile = path.join(root, 'gate-seen.json');
  await mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await mkdir(binDir, { recursive: true });

  const project = boundFixtureProject();
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity) throw new Error('fixture project must declare deployment identity');

  const runtimeRoot = path.join(root, 'srv', 'bound-gate-fixture-primary-production');
  const statePayload =
    options.status === 'active'
      ? {
          schema: 'deployment-retirement-state/v1',
          status: 'active',
          identity,
          runtimeRoot,
          releaseSha: RETIRED_SHA,
        }
      : {
          schema: 'deployment-retirement-state/v1',
          status: 'retired',
          identity,
          runtimeRoot,
          retiredRuntimeRoot: path.join(root, 'srv', 'bound-gate-fixture'),
          retiredReleaseSha: RETIRED_SHA,
          retirement: {
            revision: 1,
            startedAt: '2026-12-10T10:00:00.000Z',
            completedAt: '2026-12-10T10:01:00.000Z',
            reason: 'planned relocation',
            dataRemoved: false,
            receiptDigest: RECEIPT_DIGEST,
          },
        };

  const sshBin = path.join(binDir, 'ssh');
  await writeFileExactMode(
    sshBin,
    openSshStandIn(
      [
        `printf '%s|%s\\n' "$1" "$devkit_agent" >> ${JSON.stringify(callsFile)}`,
        `printf '%s\\n' ${JSON.stringify(JSON.stringify(statePayload))}`,
      ].join('\n'),
    ),
    { mode: 0o755 },
  );

  await writeFile(
    path.join(projectRoot, 'scripts/check-handoff.ts'),
    [
      "import { writeFile } from 'node:fs/promises';",
      `import { readRetiredDeploymentHandoff } from ${JSON.stringify(RELEASE_INDEX)};`,
      'const handoff = await readRetiredDeploymentHandoff({',
      `  expectedIdentity: ${JSON.stringify(identity)},`,
      `  repositoryRoot: ${JSON.stringify(projectRoot)},`,
      '});',
      `await writeFile(${JSON.stringify(seenFile)}, JSON.stringify(handoff));`,
      'if (handoff === null) {',
      "  console.error('live-gate-failed: no retired handoff available');",
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );

  const readCalls = async () =>
    (await Bun.file(callsFile).exists())
      ? (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean)
      : [];

  return {
    root,
    targetRoot,
    projectRoot,
    binDir,
    sshBin,
    callsFile,
    seenFile,
    project,
    identity,
    readCalls,
  };
}

test('executeReleaseGates resolves retiredDeploymentHandoff bound node from devkit bind and follows re-binds without source edits', async () => {
  const fixture = await prepareGateFixture();
  const bindLines: string[] = [];
  expect(
    await runBindCommand({
      project: fixture.project,
      args: ['production', '--node', 'node-alpha'],
      context: { targetRoot: fixture.targetRoot },
      write: (line) => bindLines.push(line),
    }),
  ).toBe(0);

  await executeReleaseGates({
    project: fixture.project,
    projectRoot: fixture.projectRoot,
    retiredDeploymentHandoff: {
      mode: 'bound',
      targetRoot: fixture.targetRoot,
      remoteCommand: fixture.sshBin,
    },
  });
  expect(await fixture.readCalls()).toEqual(['node-alpha|none']);
  expect(JSON.parse(await readFile(fixture.seenFile, 'utf8'))).toMatchObject({
    retiredReleaseSha: RETIRED_SHA,
    nodeTarget: { mode: 'ssh', sshHost: 'node-alpha', sshAgent: 'none' },
  });

  /* Re-bind to a new node alias via devkit bind: same project and gate call follow automatically. */
  expect(
    await runBindCommand({
      project: fixture.project,
      args: ['production', '--node', 'node-beta'],
      context: { targetRoot: fixture.targetRoot },
      write: (line) => bindLines.push(line),
    }),
  ).toBe(0);

  await executeEveryReleaseGate({
    project: fixture.project,
    projectRoot: fixture.projectRoot,
    retiredDeploymentHandoff: {
      mode: 'bound',
      targetRoot: fixture.targetRoot,
      remoteCommand: fixture.sshBin,
    },
  });
  expect(await fixture.readCalls()).toEqual(['node-alpha|none', 'node-beta|none']);
  expect(JSON.parse(await readFile(fixture.seenFile, 'utf8'))).toMatchObject({
    retiredReleaseSha: RETIRED_SHA,
    nodeTarget: { mode: 'ssh', sshHost: 'node-beta', sshAgent: 'none' },
  });
}, 60_000);

test('executeReleaseGates accepts plain retiredDeploymentHandoff: "bound" using DEVKIT_NODE_ROOT and PATH ssh', async () => {
  const fixture = await prepareGateFixture();
  expect(
    await runBindCommand({
      project: fixture.project,
      args: ['production', '--node', 'node-gamma'],
      context: { targetRoot: fixture.targetRoot },
      write: () => {},
    }),
  ).toBe(0);

  const adaptersIndex = path.resolve(import.meta.dir, '../src/adapters/index.ts');
  const driver = path.join(fixture.root, 'run-bound-gate.ts');
  await writeFile(
    driver,
    [
      `import { createBunRuntimeAdapter, createSystemdSupervisor } from ${JSON.stringify(adaptersIndex)};`,
      `import { defineReleaseProject, executeReleaseGates } from ${JSON.stringify(RELEASE_INDEX)};`,
      `const projectRoot = ${JSON.stringify(fixture.projectRoot)};`,
      'const project = defineReleaseProject({',
      "  id: 'bound-gate-fixture',",
      "  branch: 'main',",
      "  deployment: { deploymentId: 'primary', environment: 'production' },",
      "  sshAgent: 'none',",
      "  githubWorkflow: 'deploy.yml',",
      "  environmentLink: '.env',",
      "  verificationReportFile: 'runtime/last-release-verification.json',",
      "  attemptReportFile: 'runtime/last-release-attempt.json',",
      "  bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',",
      "  stateDirectories: ['runtime', 'logs'],",
      '  retainedReleases: 2,',
      '  lockWaitSeconds: 60,',
      "  runtime: createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),",
      "  processSupervisor: createSystemdSupervisor({ processes: { 'bound-worker': { unit: 'bound-worker.service' } } }),",
      `  commands: { gates: { executable: ${JSON.stringify(process.execPath)}, args: ['scripts/check-handoff.ts'] }, install: { executable: 'bun', args: ['-e', '0'] }, build: { executable: 'bun', args: ['-e', '0'] }, preflight: { executable: 'bun', args: ['-e', '0'] } },`,
      "  candidate: { ttlSeconds: 3600, identityFiles: ['package.json', 'bun.lock'] },",
      "  impact: { ignoredPaths: ['README.md'] },",
      "  runtimeErrorSignals: { errorLog: ['\\\\bReferenceError\\\\b'], combinedLog: [] },",
      "  processes: [{ name: 'bound-worker', cwd: '.', executable: 'src/index.ts', outputs: ['src'], stateRootEnv: [], logs: { out: 'logs/out.log', error: 'logs/error.log', combined: 'logs/combined.log' } }],",
      '  probes: [],',
      "  recovery: { verificationFailure: { withoutDatabaseChanges: 'rollback', withDatabaseChanges: 'manual' } },",
      '});',
      "await executeReleaseGates({ project, projectRoot, retiredDeploymentHandoff: 'bound' });",
    ].join('\n'),
  );

  const run = await runProcess([process.execPath, driver], fixture.projectRoot, {
    timeoutMs: 60_000,
    environmentWith: {
      DEVKIT_NODE_ROOT: fixture.targetRoot,
      PATH: `${fixture.binDir}${path.delimiter}${Bun.env.PATH ?? ''}`,
    },
  });
  expect({ exitCode: run.exitCode, stderr: run.stderr }).toEqual({
    exitCode: 0,
    stderr: '',
  });
  expect(await fixture.readCalls()).toEqual(['node-gamma|none']);
  expect(JSON.parse(await readFile(fixture.seenFile, 'utf8'))).toMatchObject({
    nodeTarget: { mode: 'ssh', sshHost: 'node-gamma', sshAgent: 'none' },
  });
}, 60_000);

test('negative controls: bound retiredDeploymentHandoff fails closed when binding is missing, invalid, undeclared, or deployment is active', async () => {
  const fixture = await prepareGateFixture();

  /* 1. Missing binding fails closed before executing gates or invoking ssh. */
  const missingError = await executeReleaseGates({
    project: fixture.project,
    projectRoot: fixture.projectRoot,
    retiredDeploymentHandoff: {
      mode: 'bound',
      targetRoot: fixture.targetRoot,
      remoteCommand: fixture.sshBin,
    },
  }).catch((error: unknown) => error);
  expect(missingError).toBeInstanceOf(ReleaseNodeBindingRefusal);
  expect(isReleaseRefusal(missingError)).toBe(true);
  if (missingError instanceof ReleaseNodeBindingRefusal) {
    expect(missingError.code).toBe('deployment-binding-missing');
    expect(missingError.message).toContain('devkit bind production --node <ssh alias>');
  }
  expect(await fixture.readCalls()).toEqual([]);
  expect(await Bun.file(fixture.seenFile).exists()).toBe(false);

  /* 2. Invalid binding file fails closed with deployment-binding-invalid. */
  const bindingFile = path.join(
    nodePolicyDirectory(fixture.targetRoot),
    deploymentBindingRelativePath({
      project: fixture.identity.projectId,
      environment: fixture.identity.environment,
    }),
  );
  await mkdir(path.dirname(bindingFile), { recursive: true });
  await writeFile(bindingFile, '{"schema":"deployment-binding/v1","node":"bad host"}\n');
  const invalidError = await executeReleaseGates({
    project: fixture.project,
    projectRoot: fixture.projectRoot,
    retiredDeploymentHandoff: {
      mode: 'bound',
      targetRoot: fixture.targetRoot,
      remoteCommand: fixture.sshBin,
    },
  }).catch((error: unknown) => error);
  expect(invalidError).toBeInstanceOf(ReleaseNodeBindingRefusal);
  if (invalidError instanceof ReleaseNodeBindingRefusal) {
    expect(invalidError.code).toBe('deployment-binding-invalid');
  }
  expect(await fixture.readCalls()).toEqual([]);

  /* 3. Undeclared deployment identity fails closed with deployment-identity-undeclared. */
  const undeclaredError = await executeReleaseGates({
    project: boundFixtureProject({ withDeployment: false }),
    projectRoot: fixture.projectRoot,
    retiredDeploymentHandoff: {
      mode: 'bound',
      targetRoot: fixture.targetRoot,
      remoteCommand: fixture.sshBin,
    },
  }).catch((error: unknown) => error);
  expect(undeclaredError).toBeInstanceOf(ReleaseNodeBindingRefusal);
  if (undeclaredError instanceof ReleaseNodeBindingRefusal) {
    expect(undeclaredError.code).toBe('deployment-identity-undeclared');
  }

  /* 4. Active deployment on bound node strips handoff and fails closed. */
  const activeFixture = await prepareGateFixture({ status: 'active' });
  expect(
    await runBindCommand({
      project: activeFixture.project,
      args: ['production', '--node', 'node-live'],
      context: { targetRoot: activeFixture.targetRoot },
      write: () => {},
    }),
  ).toBe(0);
  await expect(
    executeReleaseGates({
      project: activeFixture.project,
      projectRoot: activeFixture.projectRoot,
      retiredDeploymentHandoff: {
        mode: 'bound',
        targetRoot: activeFixture.targetRoot,
        remoteCommand: activeFixture.sshBin,
      },
    }),
  ).rejects.toThrow('Release gate wave 1 failed');
  expect(await activeFixture.readCalls()).toEqual(['node-live|none']);
  expect(JSON.parse(await readFile(activeFixture.seenFile, 'utf8'))).toBeNull();
}, 60_000);

test('public stitchdevkit/release binding reader and sshRetiredHandoffTarget expose canonical bound-node reads', async () => {
  const fixture = await prepareGateFixture();
  expect(
    await runBindCommand({
      project: fixture.project,
      args: ['production', '--node', 'node-reader'],
      context: { targetRoot: fixture.targetRoot },
      write: () => {},
    }),
  ).toBe(0);

  const binding = await readDeploymentBinding(fixture.identity, {
    targetRoot: fixture.targetRoot,
  });
  expect(DeploymentBindingSchema.parse(binding)).toEqual({
    schema: 'deployment-binding/v1',
    project: 'bound-gate-fixture',
    environment: 'production',
    node: 'node-reader',
  });

  const missing = await readDeploymentBinding(fixture.identity, {
    targetRoot: await tempRoot('unbound-root-'),
  }).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(ReleaseNodeBindingRefusal);
  expect(isReleaseRefusal(missing)).toBe(true);

  const reachable = reachableReleaseProject(
    bindReleaseProject(fixture.project, {
      repositoryRoot: '/srv/bound-gate-fixture/repo.git',
      runtimeRoot: '/srv/bound-gate-fixture',
      environmentFile: '/etc/bound-gate-fixture/production.env',
      productReleaseRegistryFile:
        '/srv/bound-gate-fixture/state/runtime/product-release-registry.json',
    }),
    binding.node,
  );
  expect(sshRetiredHandoffTarget(reachable)).toEqual({
    mode: 'ssh',
    sshHost: 'node-reader',
    sshAgent: 'none',
    runtimeRoot: '/srv/bound-gate-fixture',
  });
});
