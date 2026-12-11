import { expect, spyOn, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { bindReleaseProject } from '../src/contract/project.ts';
import { readInstallTarget } from '../src/deployment/install-target.ts';
import {
  nodePolicyDirectory,
  readThisNodeDeploymentFacts,
} from '../src/deployment/node-facts.ts';
import { assignNodeIdentity } from '../src/host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { nextAppRole } from '../src/managed-application/role-presets.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { TRAFFIC_SWITCH_POLICY_SCHEMA } from '../src/traffic-switch/node-layout.ts';
import { portableVariant } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const DEPLOYMENT: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'> = {
  deploymentId: 'primary',
  environment: 'production',
};

async function createStagedNode(nodeId: string) {
  const root = await realpath(await tempRoot(`node-half-${nodeId}-`));
  const paths = hostAppsPlatformPaths({ targetRoot: root });
  const policyDir = nodePolicyDirectory(root);
  await mkdir(policyDir, { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await writeFile(
    path.join(policyDir, 'node-profile.json'),
    `${JSON.stringify({
      schema: 'node-profile/v1',
      appsRoot: path.join(root, 'srv'),
      envRoot: path.join(root, 'etc'),
    })}\n`,
  );
  await writeFile(
    paths.profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId,
      environment: 'test',
      stateRoot: paths.stateRoot,
    })}\n`,
  );
  await assignNodeIdentity({
    stateRoot: paths.stateRoot,
    requestedNodeId: nodeId,
    version: '1.0.0',
  });
  return { root, paths, policyDir };
}

test('readInstallTarget honors explicit targetRoot even when ambient DEVKIT_NODE_ROOT points to another node', async () => {
  const ambient = await createStagedNode('ambient-node');
  const isolated = await createStagedNode('isolated-node');
  const declared = portableVariant({ deployment: DEPLOYMENT });
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: declared.id,
    ...DEPLOYMENT,
  };
  const facts = await readThisNodeDeploymentFacts({
    identity,
    environmentLink: declared.environmentLink,
    targetRoot: isolated.root,
  });
  const project = bindReleaseProject(declared, facts.facts);

  /* Positive control: explicit targetRoot resolves isolated node profile and deployment root. */
  const target = await readInstallTarget({
    project,
    deployment: identity,
    nodeId: 'isolated-node',
    targetRoot: isolated.root,
  });
  expect(target.profileFile).toBe(isolated.paths.profileFile);
  expect(target.node.nodeId).toBe('isolated-node');
  expect(target.runtimeRoot).toBe(facts.deploymentRoot);

  /* Subprocess check against conflicting ambient DEVKIT_NODE_ROOT: targetRoot wins; omitting fails closed. */
  const driver = path.join(isolated.root, 'check-install-target.ts');
  const installTargetModule = path.resolve(
    import.meta.dir,
    '../src/deployment/install-target.ts',
  );
  const portableModule = path.resolve(import.meta.dir, './fixtures/portable-project.ts');
  const projectModule = path.resolve(import.meta.dir, '../src/contract/project.ts');
  const nodeFactsModule = path.resolve(
    import.meta.dir,
    '../src/deployment/node-facts.ts',
  );
  await writeFile(
    driver,
    [
      `import { bindReleaseProject } from ${JSON.stringify(projectModule)};`,
      `import { readInstallTarget } from ${JSON.stringify(installTargetModule)};`,
      `import { readThisNodeDeploymentFacts } from ${JSON.stringify(nodeFactsModule)};`,
      `import { portableVariant } from ${JSON.stringify(portableModule)};`,
      'const mode = Bun.argv[2];',
      `const isolatedRoot = ${JSON.stringify(isolated.root)};`,
      `const declared = portableVariant({ deployment: ${JSON.stringify(DEPLOYMENT)} });`,
      `const identity = { schemaVersion: 1, projectId: declared.id, ...${JSON.stringify(DEPLOYMENT)} };`,
      'const facts = await readThisNodeDeploymentFacts({ identity, environmentLink: declared.environmentLink, targetRoot: isolatedRoot });',
      'const project = bindReleaseProject(declared, facts.facts);',
      'const result = await readInstallTarget({',
      '  project,',
      '  deployment: identity,',
      "  nodeId: 'isolated-node',",
      "  ...(mode === 'isolated' ? { targetRoot: isolatedRoot } : {}),",
      '});',
      'console.log(JSON.stringify({ nodeId: result.node.nodeId, profileFile: result.profileFile, runtimeRoot: result.runtimeRoot }));',
    ].join('\n'),
  );

  const ok = await runProcess([process.execPath, driver, 'isolated'], isolated.root, {
    timeoutMs: 60_000,
    environmentWith: { DEVKIT_NODE_ROOT: ambient.root },
  });
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(ok.stdout)).toEqual({
    nodeId: 'isolated-node',
    profileFile: isolated.paths.profileFile,
    runtimeRoot: facts.deploymentRoot,
  });

  const mismatch = await runProcess(
    [process.execPath, driver, 'ambient'],
    isolated.root,
    {
      timeoutMs: 60_000,
      environmentWith: { DEVKIT_NODE_ROOT: ambient.root },
    },
  );
  expect(mismatch.exitCode).not.toBe(0);
  expect(mismatch.stderr).toContain('deployment-install-node-mismatch');
}, 60_000);

test('runReleaseProjectCommand first-host observes traffic-switch policy under node.targetRoot instead of real /', async () => {
  const isolated = await createStagedNode('switch-node');
  const projectRoot = await realpath(await tempRoot('first-host-project-'));
  await mkdir(path.join(projectRoot, 'scripts/release'), { recursive: true });
  await writeFile(path.join(projectRoot, 'scripts/release/runner.ts'), 'export {};\n');

  const managedApplicationRelease = defineManagedApplicationRelease({
    application: {
      id: 'switch-shop',
      scripts: { check: 'check', test: 'test' },
      gateExecution: 'source',
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
      roles: [nextAppRole({ id: 'web' })],
      routes: [{ id: 'web', targetId: 'web', tls: { owner: 'none' } }],
    },
    project: {
      branch: 'main',
      stateDirectories: ['logs', 'runtime'],
      productReleaseNotApplicable: 'fixture without product version',
      availabilityMeasurementNotApplicable: 'fixture without public probe',
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    },
  });

  /* 1. Without traffic-switch.json under targetRoot, remediation names targetRoot's policy path. */
  const runFirstHost = async () => {
    const lines: string[] = [];
    const previousExit = process.exitCode;
    const logSpy = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
      lines.push(items.map(String).join(' '));
    });
    process.exitCode = 0;
    try {
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease },
        projectRoot,
        args: ['first-host'],
        node: { targetRoot: isolated.root },
      });
    } finally {
      logSpy.mockRestore();
      process.exitCode = previousExit ?? 0;
    }
    const parsed: {
      checks: Array<{
        id: string;
        status: string;
        detail: string;
        remediation: string | null;
      }>;
    } = JSON.parse(lines.join('\n'));
    return parsed.checks.find((check) => check.id === 'traffic-switch');
  };

  const withoutSwitch = await runFirstHost();
  expect(withoutSwitch).toMatchObject({ id: 'traffic-switch', status: 'ready' });
  expect(withoutSwitch?.detail).toContain('declares no traffic switch');

  /* 2. Writing traffic-switch.json under targetRoot flips the check to silent/conflicting (not undeclared). */
  const switchPolicyFile = path.join(
    isolated.root,
    'etc/stitchdevkit/traffic-switch.json',
  );
  await mkdir(path.dirname(switchPolicyFile), { recursive: true });
  await writeFile(
    switchPolicyFile,
    `${JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:18080' })}\n`,
  );
  const withSwitch = await runFirstHost();
  expect(withSwitch).toMatchObject({ id: 'traffic-switch', status: 'conflicting' });
  expect(withSwitch?.detail).toContain('declares a traffic switch that does not answer');
}, 60_000);
