import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type CliBuildManifest, signCliManifest } from 'stitchkit/cli';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { defineReleaseArtifactChannel } from '../src/artifact-channel/contract.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import type { ProjectRetiredHandoffTarget } from '../src/deployment/project-retired-handoff.ts';
import {
  probeRetiredDeploymentHandoff,
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
  RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV,
  resolveDeploymentPredecessorCommit,
  withMaterializedRetiredHandoff,
} from '../src/deployment/retired-handoff.ts';
import { retireDeployment } from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { relocateDeploymentRoot } from '../src/deployment/root-relocation.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/release-exporter.ts';
import {
  executeEveryReleaseGate,
  executeReleaseGates,
} from '../src/plan/gate-execution.ts';
import { runReleaseEngineCli } from '../src/runner/runner.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const APPS_CLI_PATH = path.resolve(import.meta.dir, '../src/apps/cli.ts');

const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-cli-app',
  deploymentId: 'primary',
  environment: 'production',
};

const signingKeys = generateKeyPairSync('ed25519');
const trustRoot = {
  keys: {
    'release-k1': String(signingKeys.publicKey.export({ type: 'spki', format: 'pem' })),
  },
};
const privateKeyPem = String(
  signingKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
);

function signedManifestJson(input: {
  name: string;
  version: string;
  commit: string;
  keyId?: string;
  signingKeyPem?: string;
}) {
  const unsigned: CliBuildManifest = {
    name: input.name,
    version: input.version,
    commit: input.commit,
    builtAt: '2026-12-06T10:00:00.000Z',
    assets: [
      {
        platform: 'linux',
        arch: 'x64',
        url: 'https://api.example.com/cli/channels/stable/example-cli-linux-x64.gz',
        compression: 'gzip',
        sha256: 'c'.repeat(64),
        size: 1024,
      },
    ],
  };
  const signature = signCliManifest(unsigned, {
    privateKey: input.signingKeyPem ?? privateKeyPem,
    keyId: input.keyId ?? 'release-k1',
  });
  return `${JSON.stringify({ ...unsigned, signature }, null, 2)}\n`;
}

async function initGitFixture(
  root: string,
  tag = 'main',
): Promise<{
  repoRoot: string;
  shaPrev: string;
  shaNext: string;
}> {
  const repoRoot = path.join(root, 'repo');
  await mkdir(repoRoot, { recursive: true });
  await git(repoRoot, 'init', '--quiet', '-b', 'main');
  await git(repoRoot, 'config', 'user.email', 'release@example.invalid');
  await git(repoRoot, 'config', 'user.name', 'Release Fixture');
  await writeFile(path.join(repoRoot, 'version.txt'), `1.2.0-${tag}\n`);
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '--quiet', '-m', `v1.2.0 (${tag})`);
  const shaPrev = (await git(repoRoot, 'rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repoRoot, 'version.txt'), `1.3.0-${tag}\n`);
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '--quiet', '-m', `v1.3.0 (${tag})`);
  const shaNext = (await git(repoRoot, 'rev-parse', 'HEAD')).trim();
  return { repoRoot, shaPrev, shaNext };
}

async function setupStagedNode(root: string) {
  const nodeRoot = path.join(root, 'node-root');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: nodeRoot });
  const catalogFile = path.join(paths.stateRoot, 'catalog.json');
  const observationStateRoot = path.join(paths.stateRoot, 'node-release-observation');
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await writeFile(
    paths.profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-prod-fixture',
      environment: 'production',
      stateRoot: paths.stateRoot,
    })}\n`,
  );
  await mkdir(observationStateRoot, { recursive: true });

  // Thin `apps` and `ssh` wrappers exercising the real `apps/cli.ts` over loopback SSH.
  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  const appsBin = path.join(binDir, 'apps');
  await writeFile(
    appsBin,
    `#!/bin/sh\nset -eu\nexport ${NODE_ROOT_ENVIRONMENT}=${JSON.stringify(nodeRoot)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(APPS_CLI_PATH)} "$@"\n`,
  );
  await chmod(appsBin, 0o755);

  const sshBin = path.join(binDir, 'ssh');
  await writeFile(
    sshBin,
    openSshStandIn(`PATH=${JSON.stringify(binDir)}:"$PATH" /bin/sh -c "$2"`),
  );
  await chmod(sshBin, 0o755);

  const oldRoot = path.join(root, 'srv-old');
  const newRoot = path.join(root, 'srv-new');
  await mkdir(oldRoot, { recursive: true });
  await mkdir(newRoot, { recursive: true });
  return {
    nodeRoot,
    profileFile: paths.profileFile,
    stateRoot: paths.stateRoot,
    catalogFile,
    observationStateRoot,
    stagedObservationStateRoot: paths.observationStateRoot,
    oldRoot,
    newRoot,
    sshBin,
    binDir,
  };
}

describe('full self-hosted artifact channel relocation lifecycle', () => {
  test('active HTTP 502 fails closed, while retired + relocated deployment passes SSH & local gates without permitting downgrades or forged signatures', async () => {
    const root = await tempRoot('relocate-e2e-');
    const { repoRoot, shaPrev, shaNext } = await initGitFixture(root);
    const node = await setupStagedNode(root);

    // 1. Register active deployment at oldRoot with signed CLI manifest on disk.
    await assignDeploymentRoot({
      stateRoot: node.stateRoot,
      identity: IDENTITY,
      declaredRoot: node.oldRoot,
    });
    await registerHostAppsDeployment({
      catalogFile: node.catalogFile,
      runtimeRoot: node.oldRoot,
      manifest: ProductionRuntimeManifestSchema.parse({
        schema: 'runtime-manifest/v1',
        identity: IDENTITY,
        releaseSha: shaPrev,
        rollbackIdentity: null,
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'api',
            kind: 'static',
            serving: { root: 'api' },
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['ready'],
          },
        ],
        routes: [],
      }),
    });
    await registerNodeReleaseObservationSource({
      stateRoot: node.observationStateRoot,
      identity: IDENTITY,
      runtimeRoot: node.oldRoot,
    });

    const oldDistDir = path.join(node.oldRoot, 'state/cli-distribution');
    const newDistDir = path.join(node.newRoot, 'state/cli-distribution');
    const oldManifestPath = path.join(oldDistDir, 'channels/stable/manifest.json');
    await mkdir(path.dirname(oldManifestPath), { recursive: true });
    await writeFile(
      oldManifestPath,
      signedManifestJson({ name: 'example-cli', version: '1.2.0', commit: shaPrev }),
    );

    const makeChannel = (distributionDir: string, candidateVersionOverride?: string) =>
      defineReleaseArtifactChannel({
        id: 'cli-publication',
        artifactName: 'example-cli',
        label: 'CLI',
        manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
        readDeployedCommit: async () => {
          throw new Error('HTTP 502 Bad Gateway');
        },
        versionAt: async (sha) => (sha === shaPrev ? '1.2.0' : '1.3.0'),
        ...(candidateVersionOverride
          ? { candidateVersion: async () => candidateVersionOverride }
          : {}),
        publication: {
          baseUrl: 'https://api.example.com',
          distributionDir,
          command: ['bun', 'run', 'publish'],
        },
        manualRecovery: 'run publish',
        unpublishedState: 'stitchkit-cli-distribution',
        requireSignature: true,
        trust: trustRoot,
      });

    const http502Fetch = async () => new Response('Bad Gateway', { status: 502 });

    // Negative control: while ACTIVE in catalog.json, probe returns null and HTTP 502 fails closed.
    const activeProbe = await probeRetiredDeploymentHandoff({
      identity: IDENTITY,
      runtimeRoot: node.oldRoot,
      target: { mode: 'ssh', sshHost: 'prod-fixture', remoteCommand: node.sshBin },
    });
    expect(activeProbe).toBeNull();
    const activeGate = await runArtifactPublicationGate(makeChannel(oldDistDir), {
      repositoryRoot: repoRoot,
      env: {},
      fetch: http502Fetch,
      stdout: () => {},
      stderr: () => {},
    });
    expect(activeGate.ok).toBe(false);
    expect(activeGate.channels[0]?.message).toContain('HTTP 502');

    // 2. Retire active deployment -> copy state/ -> relocate deployment root to newRoot.
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: node.profileFile,
      catalogFile: node.catalogFile,
      stateRoot: node.stateRoot,
      includeRoot: null,
    });
    const retired = await retireDeployment({
      stateRoot: node.stateRoot,
      identity: IDENTITY,
      reason: 'move runtime root to /srv',
      driver,
    });
    expect(retired.stoppedAt).toBeNull();
    expect(retired.retiredReleaseSha).toBe(shaPrev);

    await cp(path.join(node.oldRoot, 'state'), path.join(node.newRoot, 'state'), {
      recursive: true,
    });
    const relocation = await relocateDeploymentRoot({
      stateRoot: node.stateRoot,
      catalogFile: node.catalogFile,
      observationStateRoot: node.observationStateRoot,
      profileFile: node.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: node.newRoot,
    });
    expect(relocation.status).toBe('relocated');

    // Simulate parallel prewarm marking observation accepted before `<newRoot>/current` exists.
    await registerNodeReleaseObservationSource({
      stateRoot: node.observationStateRoot,
      identity: IDENTITY,
      runtimeRoot: node.newRoot,
    });
    await registerNodeReleaseObservationSource({
      stateRoot: node.stagedObservationStateRoot,
      identity: IDENTITY,
      runtimeRoot: node.newRoot,
    });

    // 3. Direct-mode SSH probe issues handoff; both artifact-gate and predecessor gate pass over SSH!
    const sshHandoff = await probeRetiredDeploymentHandoff({
      identity: IDENTITY,
      runtimeRoot: node.newRoot,
      target: { mode: 'ssh', sshHost: 'prod-fixture', remoteCommand: node.sshBin },
    });
    expect(sshHandoff).not.toBeNull();
    expect(sshHandoff?.retiredReleaseSha).toBe(shaPrev);

    await withMaterializedRetiredHandoff(sshHandoff, async (handoffEnv) => {
      expect(handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_ENV]).toBeDefined();
      const gateResult = await runArtifactPublicationGate(makeChannel(newDistDir), {
        repositoryRoot: repoRoot,
        env: handoffEnv,
        fetch: http502Fetch,
        remoteCommand: node.sshBin,
        stdout: () => {},
        stderr: () => {},
      });
      expect(gateResult.ok, gateResult.channels[0]?.message).toBe(true);
      expect(gateResult.channels[0]?.message).toContain('advances 1.2.0 -> 1.3.0');
      expect(gateResult.channels[0]?.message).toContain('retired deployment handoff');

      // Consumer predecessor gate passes via the same handoff & node verification.
      const predecessor = await resolveDeploymentPredecessorCommit({
        expectedIdentity: IDENTITY,
        expectedRuntimeRoot: node.newRoot,
        expectedSshHost: 'prod-fixture',
        env: handoffEnv,
        remoteCommand: node.sshBin,
        readLive: async () => {
          throw new Error('HTTP 502');
        },
      });
      expect(predecessor).toMatchObject({
        commit: shaPrev,
        source: 'retired-handoff',
      });

      // Negative control: version downgrade is still REFUSED during relocation!
      const downgradeGate = await runArtifactPublicationGate(
        makeChannel(newDistDir, '1.1.0'),
        {
          repositoryRoot: repoRoot,
          env: handoffEnv,
          fetch: http502Fetch,
          remoteCommand: node.sshBin,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(downgradeGate.ok).toBe(false);
      expect(downgradeGate.channels[0]?.message).toContain('version only moves forward');

      // Negative control: forged signature on relocated manifest is REFUSED!
      const rogueKeys = generateKeyPairSync('ed25519');
      const newManifestPath = path.join(newDistDir, 'channels/stable/manifest.json');
      await writeFile(
        newManifestPath,
        signedManifestJson({
          name: 'example-cli',
          version: '1.2.0',
          commit: shaPrev,
          signingKeyPem: String(
            rogueKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
          ),
        }),
      );
      const forgedGate = await runArtifactPublicationGate(makeChannel(newDistDir), {
        repositoryRoot: repoRoot,
        env: handoffEnv,
        fetch: http502Fetch,
        remoteCommand: node.sshBin,
        stdout: () => {},
        stderr: () => {},
      });
      expect(forgedGate.ok).toBe(false);
      expect(forgedGate.channels[0]?.message).toContain('manifest signature rejected');

      // Restore genuine manifest and verify local-mode handoff works too.
      await writeFile(
        newManifestPath,
        signedManifestJson({ name: 'example-cli', version: '1.2.0', commit: shaPrev }),
      );
    });

    // 4. Local-mode handoff verification + post-deploy re-registration flipping back to active.
    const localLocation = {
      stateRoot: node.stateRoot,
      catalogFile: node.catalogFile,
      observationStateRoot: node.observationStateRoot,
    };
    const localHandoff = await probeRetiredDeploymentHandoff({
      identity: IDENTITY,
      runtimeRoot: node.newRoot,
      target: { mode: 'local', localLocation },
    });
    expect(localHandoff).not.toBeNull();
    await withMaterializedRetiredHandoff(localHandoff, async (handoffEnv) => {
      const localGate = await runArtifactPublicationGate(makeChannel(newDistDir), {
        repositoryRoot: repoRoot,
        env: handoffEnv,
        fetch: http502Fetch,
        localLocation,
        stdout: () => {},
        stderr: () => {},
      });
      expect(localGate.ok, localGate.channels[0]?.message).toBe(true);

      // Simulate activation registering the deployment at newRoot in catalog.json.
      await registerHostAppsDeployment({
        catalogFile: node.catalogFile,
        runtimeRoot: node.newRoot,
        manifest: ProductionRuntimeManifestSchema.parse({
          schema: 'runtime-manifest/v1',
          identity: IDENTITY,
          releaseSha: shaNext,
          rollbackIdentity: null,
          policy: {
            mode: 'production',
            dev: false,
            watch: false,
            hmr: false,
            build: false,
            typecheck: false,
          },
          targets: [
            {
              id: 'api',
              kind: 'static',
              serving: { root: 'api' },
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: ['ready'],
            },
          ],
          routes: [],
        }),
      });

      // Immediately after registration, reusing the handoff is REFUSED!
      const reusedAfterDeploy = await runArtifactPublicationGate(
        makeChannel(newDistDir),
        {
          repositoryRoot: repoRoot,
          env: handoffEnv,
          fetch: http502Fetch,
          localLocation,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(reusedAfterDeploy.ok).toBe(false);
      expect(reusedAfterDeploy.channels[0]?.message).toContain('deployment-not-retired');
    });
  });

  test('local executeReleaseGates and runner gate pass for retired deployments, isolate nested synthetic unit tests without env:{}, and fail closed when active', async () => {
    const root = await tempRoot('relocate-local-gate-');
    const { repoRoot, shaPrev, shaNext } = await initGitFixture(root);
    const syntheticFixtureRoot = path.join(root, 'synthetic-fixture');
    await mkdir(syntheticFixtureRoot, { recursive: true });
    const { repoRoot: syntheticRepoRoot, shaPrev: syntheticPrev } = await initGitFixture(
      syntheticFixtureRoot,
      'synthetic',
    );
    expect(syntheticPrev).not.toBe(shaPrev);
    const node = await setupStagedNode(root);

    await assignDeploymentRoot({
      stateRoot: node.stateRoot,
      identity: IDENTITY,
      declaredRoot: node.oldRoot,
    });
    await registerHostAppsDeployment({
      catalogFile: node.catalogFile,
      runtimeRoot: node.oldRoot,
      manifest: ProductionRuntimeManifestSchema.parse({
        schema: 'runtime-manifest/v1',
        identity: IDENTITY,
        releaseSha: shaPrev,
        rollbackIdentity: null,
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'api',
            kind: 'static',
            serving: { root: 'api' },
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['ready'],
          },
        ],
        routes: [],
      }),
    });

    const oldDistDir = path.join(node.oldRoot, 'state/cli-distribution');
    const newDistDir = path.join(node.newRoot, 'state/cli-distribution');
    const oldManifestPath = path.join(oldDistDir, 'channels/stable/manifest.json');
    await mkdir(path.dirname(oldManifestPath), { recursive: true });
    await writeFile(
      oldManifestPath,
      signedManifestJson({ name: 'example-cli', version: '1.2.0', commit: shaPrev }),
    );

    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: node.profileFile,
      catalogFile: node.catalogFile,
      stateRoot: node.stateRoot,
      includeRoot: null,
    });
    await retireDeployment({
      stateRoot: node.stateRoot,
      identity: IDENTITY,
      reason: 'relocate runtime root',
      driver,
    });
    await cp(path.join(node.oldRoot, 'state'), path.join(node.newRoot, 'state'), {
      recursive: true,
    });
    await relocateDeploymentRoot({
      stateRoot: node.stateRoot,
      catalogFile: node.catalogFile,
      observationStateRoot: node.observationStateRoot,
      profileFile: node.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: node.newRoot,
    });

    // Gate 1: Real artifact publication gate on repoRoot (HTTP returns 502, must use retired handoff).
    const artifactGateModule = path.resolve(
      import.meta.dir,
      '../src/artifact-channel/gate.ts',
    );
    const artifactContractModule = path.resolve(
      import.meta.dir,
      '../src/artifact-channel/contract.ts',
    );
    const cliGateScript = path.join(repoRoot, 'check-cli.ts');
    await writeFile(
      cliGateScript,
      [
        `import { defineReleaseArtifactChannel } from ${JSON.stringify(artifactContractModule)};`,
        `import { runArtifactPublicationGate } from ${JSON.stringify(artifactGateModule)};`,
        'const channel = defineReleaseArtifactChannel({',
        `  id: 'cli-publication',`,
        `  artifactName: 'example-cli',`,
        `  label: 'CLI',`,
        `  manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',`,
        `  readDeployedCommit: async () => { throw new Error('HTTP 502 Bad Gateway'); },`,
        `  versionAt: async (sha) => (sha === ${JSON.stringify(shaPrev)} ? '1.2.0' : '1.3.0'),`,
        '  publication: {',
        `    baseUrl: 'https://api.example.com',`,
        `    distributionDir: ${JSON.stringify(newDistDir)},`,
        `    command: ['bun', 'run', 'publish'],`,
        '  },',
        `  manualRecovery: 'run publish',`,
        '  requireSignature: true,',
        `  trust: ${JSON.stringify(trustRoot)},`,
        '});',
        'const result = await runArtifactPublicationGate(channel, {',
        '  repositoryRoot: process.cwd(),',
        `  fetch: async () => new Response('Bad Gateway', { status: 502 }),`,
        `  remoteCommand: ${JSON.stringify(node.sshBin)},`,
        '  stdout: () => {},',
        '  stderr: () => {},',
        '});',
        `if (!result.ok) throw new Error(result.channels.map((c) => c.message).join('; '));`,
      ].join('\n'),
    );

    // Gate 2: Nested synthetic unit test calling runArtifactPublicationGate WITHOUT `env: {}`.
    // Must ignore the outer repo's retired handoff rather than pulling prod retiredReleaseSha.
    const syntheticManifest = signedManifestJson({
      name: 'example-cli',
      version: '1.2.0',
      commit: syntheticPrev,
    });
    const syntheticSeenFile = path.join(root, 'synthetic-handoff-seen.txt');
    const unitTestScript = path.join(repoRoot, 'synthetic-channel.test.ts');
    await writeFile(
      unitTestScript,
      [
        `import { defineReleaseArtifactChannel } from ${JSON.stringify(artifactContractModule)};`,
        `import { runArtifactPublicationGate } from ${JSON.stringify(artifactGateModule)};`,
        `await Bun.write(${JSON.stringify(syntheticSeenFile)}, String(Boolean(Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_ENV)}])));`,
        'const channel = defineReleaseArtifactChannel({',
        `  id: 'synthetic-cli',`,
        `  artifactName: 'example-cli',`,
        `  label: 'Synthetic CLI',`,
        `  manifestUrl: 'http://127.0.0.1:41999/cli/channels/stable/manifest.json',`,
        `  readDeployedCommit: async () => ${JSON.stringify(syntheticPrev)},`,
        '  versionAt: async (sha) => {',
        `    if (sha === ${JSON.stringify(shaPrev)}) throw new Error('leaked outer retiredReleaseSha into synthetic test repo');`,
        `    return sha === ${JSON.stringify(syntheticPrev)} ? '1.2.0' : '1.3.0';`,
        '  },',
        `  manualRecovery: 'run publish',`,
        '  requireSignature: true,',
        `  trust: ${JSON.stringify(trustRoot)},`,
        '});',
        'const result = await runArtifactPublicationGate(channel, {',
        `  repositoryRoot: ${JSON.stringify(syntheticRepoRoot)},`,
        `  fetch: async () => new Response(${JSON.stringify(syntheticManifest)}, { status: 200 }),`,
        '  stdout: () => {},',
        '  stderr: () => {},',
        '});',
        `if (!result.ok) throw new Error(result.channels.map((c) => c.message).join('; '));`,
      ].join('\n'),
    );

    // Gate 3: Explicitly opted-out unit test step (`retiredHandoff: 'omit'`).
    const omittedEnvScript = path.join(repoRoot, 'check-omitted.ts');
    await writeFile(
      omittedEnvScript,
      [
        `if (Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_ENV)}] !== undefined) {`,
        `  throw new Error('handoff leaked into retiredHandoff: omit gate');`,
        '}',
        `if (Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV)}] !== undefined) {`,
        `  throw new Error('handoff repositoryRoot leaked into retiredHandoff: omit gate');`,
        '}',
      ].join('\n'),
    );

    const project = boundReleaseProject({
      ...portableProject,
      id: IDENTITY.projectId,
      sshHost: 'prod-fixture',
      runtimeRoot: undefined,
      /* This repository generates nothing: the runner gate runs a declared generation first. */
      commands: { ...portableProject.commands, generate: undefined },
      observation: {
        enabled: true,
        deploymentId: IDENTITY.deploymentId,
        environment: IDENTITY.environment,
      },
      runtime: {
        id: 'fixture-bun',
        async inspect() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
        async assertCurrent() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
      },
      componentCommands: {
        gates: {
          'cli-publication': {
            executable: process.execPath,
            args: [cliGateScript],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
          'contract-tests': {
            executable: process.execPath,
            args: [unitTestScript],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
          'isolated-tests': {
            executable: process.execPath,
            args: [omittedEnvScript],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
            retiredHandoff: 'omit',
          },
        },
        builds: {},
      },
    });

    const sshProbeTarget: ProjectRetiredHandoffTarget = {
      mode: 'ssh',
      sshHost: project.sshHost,
      remoteCommand: node.sshBin,
    };

    // 1. Local executeEveryReleaseGate passes across all 3 gates with node-assigned runtimeRoot.
    const everyResult = await executeEveryReleaseGate({
      project,
      projectRoot: repoRoot,
      retiredDeploymentHandoff: sshProbeTarget,
    });
    expect(everyResult.gates).toEqual([
      'cli-publication',
      'contract-tests',
      'isolated-tests',
    ]);
    // Proves ambient handoff was genuinely present inside contract-tests and isolated by repositoryRoot.
    expect(await Bun.file(syntheticSeenFile).text()).toBe('true');

    // 2. Local runner `gate` (WITHOUT --evidence-out) passes with the same node probe.
    await runReleaseEngineCli(project, repoRoot, ['gate'], {
      retiredDeploymentHandoff: sshProbeTarget,
    });

    // 3. Negative control: once active again in catalog.json, local executeReleaseGates and runner gate FAIL CLOSED!
    await registerHostAppsDeployment({
      catalogFile: node.catalogFile,
      runtimeRoot: node.newRoot,
      manifest: ProductionRuntimeManifestSchema.parse({
        schema: 'runtime-manifest/v1',
        identity: IDENTITY,
        releaseSha: shaNext,
        rollbackIdentity: null,
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'api',
            kind: 'static',
            serving: { root: 'api' },
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: ['ready'],
          },
        ],
        routes: [],
      }),
    });

    await expect(
      executeEveryReleaseGate({
        project,
        projectRoot: repoRoot,
        retiredDeploymentHandoff: sshProbeTarget,
      }),
    ).rejects.toThrow('Release gate wave 1 failed');
    // Active deployment strips ambient handoff and fails closed on live HTTP 502.
    expect(await Bun.file(syntheticSeenFile).text()).toBe('false');

    await expect(
      executeReleaseGates({
        project: {
          ...project,
          commands: {
            ...project.commands,
            gates: { executable: process.execPath, args: [cliGateScript] },
          },
        },
        projectRoot: repoRoot,
        retiredDeploymentHandoff: sshProbeTarget,
      }),
    ).rejects.toThrow('Release gate wave 1 failed');

    await expect(
      runReleaseEngineCli(project, repoRoot, ['gate'], {
        retiredDeploymentHandoff: sshProbeTarget,
      }),
    ).rejects.toThrow('Release gate wave 1 failed');
  });
});
