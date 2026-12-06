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
import {
  probeRetiredDeploymentHandoff,
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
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
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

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

async function initGitFixture(root: string): Promise<{
  repoRoot: string;
  shaPrev: string;
  shaNext: string;
}> {
  const repoRoot = path.join(root, 'repo');
  await mkdir(repoRoot, { recursive: true });
  await git(repoRoot, 'init', '--quiet', '-b', 'main');
  await git(repoRoot, 'config', 'user.email', 'release@example.invalid');
  await git(repoRoot, 'config', 'user.name', 'Release Fixture');
  await writeFile(path.join(repoRoot, 'version.txt'), '1.2.0\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '--quiet', '-m', 'v1.2.0');
  const shaPrev = (await git(repoRoot, 'rev-parse', 'HEAD')).trim();
  await writeFile(path.join(repoRoot, 'version.txt'), '1.3.0\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '--quiet', '-m', 'v1.3.0');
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
});
