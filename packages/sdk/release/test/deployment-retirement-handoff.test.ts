import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, canonicalJson } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import {
  probeRetiredDeploymentHandoff,
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
  RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV,
  type RetiredDeploymentHandoff,
  RetiredDeploymentHandoffSchema,
  readRetiredDeploymentHandoff,
  resolveDeploymentPredecessorCommit,
  verifyRetiredDeploymentHandoff,
  withMaterializedRetiredHandoff,
} from '../src/deployment/retired-handoff.ts';
import {
  deriveArtifactManifestRelativePath,
  readRetiredDeploymentArtifactManifest,
} from '../src/deployment/retired-manifest.ts';
import {
  readDeploymentRetirement,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import { readDeploymentRetirementState } from '../src/deployment/retirement-state.ts';
import { relocateDeploymentRoot } from '../src/deployment/root-relocation.ts';
import { assignDeploymentRoot } from '../src/deployment/roots.ts';
import type { StageOperatorInput } from '../src/engine/command.ts';
import {
  commandWasExecuted,
  runCommandWithWitness,
} from '../src/engine/command-satisfaction.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/release-exporter.ts';
import { ProductReleaseSchema } from '../src/product/product-release-contract.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
} from '../src/product/product-release-registry.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';

const tempRoot = temporaryRoots();
const SHA_PREV = '1'.repeat(40);
const SHA_NEXT = '2'.repeat(40);
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-shop',
  deploymentId: 'production',
  environment: 'production',
};

async function setupNodeFixture(prefix: string) {
  const root = await tempRoot(prefix);
  const stateRoot = path.join(root, 'node-state');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const observationStateRoot = path.join(stateRoot, 'node-release-observation');
  const profileFile = path.join(root, 'apps-profile.json');
  const oldRoot = path.join(root, 'srv-old');
  const newRoot = path.join(root, 'srv-new');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(oldRoot, { recursive: true });
  await mkdir(newRoot, { recursive: true });
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
    })}\n`,
  );
  await mkdir(observationStateRoot, { recursive: true });
  return {
    root,
    stateRoot,
    catalogFile,
    observationStateRoot,
    profileFile,
    oldRoot,
    newRoot,
  };
}

async function registerActiveDeployment(
  f: Awaited<ReturnType<typeof setupNodeFixture>>,
  runtimeRoot: string,
  releaseSha: string,
) {
  await assignDeploymentRoot({
    stateRoot: f.stateRoot,
    identity: IDENTITY,
    declaredRoot: runtimeRoot,
  });
  await registerHostAppsDeployment({
    catalogFile: f.catalogFile,
    runtimeRoot,
    manifest: ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: IDENTITY,
      releaseSha,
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
          id: 'web',
          kind: 'static',
          serving: { root: 'site' },
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['ready'],
        },
      ],
      routes: [],
    }),
  });
}

describe('deployment retirement state, manifest guard and handoff verification', () => {
  test('captures retiredReleaseSha and retiredRuntimeRoot, survives pre-activation checkpoint, and preserves metadata on idempotent re-retire', async () => {
    const f = await setupNodeFixture('ret-state-');
    await registerActiveDeployment(f, f.oldRoot, SHA_PREV);
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: IDENTITY,
      runtimeRoot: f.oldRoot,
    });

    const before = await readDeploymentRetirementState({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
    });
    expect(before).toMatchObject({
      status: 'active',
      runtimeRoot: f.oldRoot,
      releaseSha: SHA_PREV,
    });

    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
      includeRoot: null,
    });
    const retired = await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'relocate root',
      driver,
    });
    expect(retired.retiredReleaseSha).toBe(SHA_PREV);
    expect(retired.retiredRuntimeRoot).toBe(f.oldRoot);

    // Idempotent repeat retirement preserves prior provenance instead of clearing it.
    const retiredAgain = await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'relocate root repeat',
      driver,
    });
    expect(retiredAgain.retiredReleaseSha).toBe(SHA_PREV);
    expect(retiredAgain.retiredRuntimeRoot).toBe(f.oldRoot);
    expect(retiredAgain.revision).toBeGreaterThan(retired.revision);

    const relocated = await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: f.newRoot,
    });
    expect(relocated.status).toBe('relocated');

    // Simulate prewarm/writeAttempt marking observation checkpoint accepted before `current` exists.
    await registerNodeReleaseObservationSource({
      stateRoot: f.observationStateRoot,
      identity: IDENTITY,
      runtimeRoot: f.newRoot,
    });
    const preActivation = await readDeploymentRetirementState({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
    });
    expect(preActivation).toMatchObject({
      status: 'retired',
      runtimeRoot: f.newRoot,
      retiredRuntimeRoot: f.oldRoot,
      retiredReleaseSha: SHA_PREV,
    });

    // As soon as activation creates `<newRoot>/current`, state flips immediately to `active`.
    await mkdir(path.join(f.newRoot, 'releases', SHA_NEXT), { recursive: true });
    await symlink(
      path.join(f.newRoot, 'releases', SHA_NEXT),
      path.join(f.newRoot, 'current'),
    );
    const postActivation = await readDeploymentRetirementState({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
    });
    expect(postActivation.status).toBe('active');
  });

  test('falls back to verified product-release-registry.json on pre-0.306.0 tombstones while excluding unverified targets', async () => {
    const f = await setupNodeFixture('ret-legacy-');
    await assignDeploymentRoot({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      declaredRoot: f.newRoot,
    });
    // Simulate legacy tombstone without retiredReleaseSha / retiredRuntimeRoot.
    const legacy = await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'legacy retire',
      driver: {
        async removeRoute() {},
        async stopProcesses() {},
        async removeUnits() {},
        async unregister() {},
      },
    });
    expect(legacy.retiredReleaseSha).toBeUndefined();

    const registryFile = path.join(
      f.newRoot,
      'state/runtime/product-release-registry.json',
    );
    await mkdir(path.dirname(registryFile), { recursive: true });
    await initializeProductReleaseRegistry(registryFile);
    const unit = {
      id: 'app',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['dist'],
      versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      targets: ['production'],
      members: [],
    };
    const buildPub = (version: string, sha: string) => ({
      release: ProductReleaseSchema.parse({
        schema: 'product-release/v1',
        unit,
        version,
        tag: `v${version}`,
        identity: computeReleaseIdentity({ sha, buildInputFingerprints: {} }),
        shippingDigest: 'a'.repeat(64),
        notes: 'Release notes for verified publication.',
        impact: { kind: 'patch', audience: [], migration: '' },
      }),
      artifact: {
        target: 'production',
        platform: { os: 'linux', arch: 'x64', runtime: 'bun-1.4.5' },
        outputs: { 'dist/app': { sha, digest: 'b'.repeat(64) } },
      },
    });
    const first = buildPub('2026.12.05.1', SHA_PREV);
    await publishProductRelease({
      registryFile,
      release: first.release,
      artifact: first.artifact,
    });
    const second = buildPub('2026.12.06.1', SHA_NEXT);
    await publishProductRelease({
      registryFile,
      release: second.release,
      artifact: second.artifact,
      provisional: true,
    });

    const state = await readDeploymentRetirementState({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
    });
    expect(state).toMatchObject({
      status: 'retired',
      retiredReleaseSha: SHA_PREV,
      retiredRuntimeRoot: null,
    });
  });

  test('readRetiredDeploymentArtifactManifest and apps CLI enforce containment, symlinks, uncopied manifests, and active refusals', async () => {
    const f = await setupNodeFixture('ret-manifest-');
    await registerActiveDeployment(f, f.oldRoot, SHA_PREV);
    const oldManifest = path.join(
      f.oldRoot,
      'state/cli-distribution/channels/stable/manifest.json',
    );
    await mkdir(path.dirname(oldManifest), { recursive: true });
    await writeFile(oldManifest, '{"name":"example-cli"}\n');

    // Active deployment MUST refuse offline manifest reads.
    const activeRefused = await readRetiredDeploymentArtifactManifest({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
      distributionDir: path.join(f.oldRoot, 'state/cli-distribution'),
      relativePath: 'channels/stable/manifest.json',
    });
    expect(activeRefused).toMatchObject({
      status: 'refused',
      reason: 'deployment-not-retired',
    });

    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
      includeRoot: null,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'relocate',
      driver,
    });
    await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: f.newRoot,
    });

    const newDistDir = path.join(f.newRoot, 'state/cli-distribution');
    // Uncopied manifest still sitting in previous root -> refused!
    const uncopied = await readRetiredDeploymentArtifactManifest({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
      distributionDir: newDistDir,
      relativePath: 'channels/stable/manifest.json',
    });
    expect(uncopied).toMatchObject({
      status: 'refused',
      reason: 'manifest-still-at-previous-root',
    });

    // Outside runtimeRoot -> refused!
    const outside = await readRetiredDeploymentArtifactManifest({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      identity: IDENTITY,
      distributionDir: f.oldRoot,
      relativePath: 'channels/stable/manifest.json',
    });
    expect(outside).toMatchObject({
      status: 'refused',
      reason: 'distribution-dir-outside-runtime-root',
    });

    // Copy manifest to newRoot and test apps CLI with kebab-case flags.
    const newManifest = path.join(newDistDir, 'channels/stable/manifest.json');
    await mkdir(path.dirname(newManifest), { recursive: true });
    await writeFile(newManifest, '{"name":"example-cli"}\n');

    const location = {
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
    };
    const stateOut: string[] = [];
    const stateExit = await runHostAppsCli({
      args: [
        'deployment-retirement-state',
        IDENTITY.projectId,
        IDENTITY.deploymentId,
        IDENTITY.environment,
        '--json',
      ],
      deploymentRootLocation: location,
      write: (line) => stateOut.push(line),
    });
    expect(stateExit).toBe(0);
    expect(JSON.parse(stateOut.join(''))).toMatchObject({
      status: 'retired',
      runtimeRoot: f.newRoot,
      retiredReleaseSha: SHA_PREV,
    });

    const manifestOut: string[] = [];
    const manifestExit = await runHostAppsCli({
      args: [
        'deployment-retired-manifest',
        IDENTITY.projectId,
        IDENTITY.deploymentId,
        IDENTITY.environment,
        '--distribution-dir',
        newDistDir,
        '--relative-path',
        'channels/stable/manifest.json',
        '--json',
      ],
      deploymentRootLocation: location,
      write: (line) => manifestOut.push(line),
    });
    expect(manifestExit).toBe(0);
    expect(JSON.parse(manifestOut.join(''))).toMatchObject({
      status: 'found',
      manifestPath: newManifest,
      manifestText: '{"name":"example-cli"}\n',
      retiredReleaseSha: SHA_PREV,
    });

    // Symlink leaf refused via CLI with exit 1.
    const symlinkDir = path.join(f.newRoot, 'state/cli-symlink/channels/stable');
    await mkdir(symlinkDir, { recursive: true });
    await symlink(newManifest, path.join(symlinkDir, 'manifest.json'));
    const symOut: string[] = [];
    const symExit = await runHostAppsCli({
      args: [
        'deployment-retired-manifest',
        IDENTITY.projectId,
        IDENTITY.deploymentId,
        IDENTITY.environment,
        '--distribution-dir',
        path.join(f.newRoot, 'state/cli-symlink'),
        '--relative-path',
        'channels/stable/manifest.json',
        '--json',
      ],
      deploymentRootLocation: location,
      write: (line) => symOut.push(line),
    });
    expect(symExit).toBe(1);
    expect(JSON.parse(symOut.join(''))).toMatchObject({
      status: 'refused',
      reason: 'manifest-path-symlink',
    });

    expect(
      deriveArtifactManifestRelativePath(
        'https://api.example.com/cli/channels/stable/manifest.json',
      ),
    ).toBe('channels/stable/manifest.json');
    expect(
      deriveArtifactManifestRelativePath('https://api.example.com/cli/manifest.json'),
    ).toBe('manifest.json');
    expect(() =>
      deriveArtifactManifestRelativePath('https://api.example.com/cli/other.json'),
    ).toThrow();
  });

  test('resolveDeploymentPredecessorCommit fails closed on live 502, rejects forged/mismatched handoffs, and accepts verified handoffs', async () => {
    const f = await setupNodeFixture('ret-pred-');
    await registerActiveDeployment(f, f.oldRoot, SHA_PREV);
    const location = {
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
    };

    // 1. Live 502 with no handoff env -> fails closed!
    await expect(
      resolveDeploymentPredecessorCommit({
        expectedIdentity: IDENTITY,
        env: {},
        readLive: async () => {
          throw new Error('HTTP 502');
        },
        localLocation: location,
      }),
    ).rejects.toThrow('HTTP 502');

    // 2. Empty env var -> fails closed (never treated as unset).
    await expect(
      readRetiredDeploymentHandoff({
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: '' },
      }),
    ).rejects.toThrow('retired-deployment-handoff-invalid-path');

    // Retire & relocate cleanly.
    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
      includeRoot: null,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'relocate',
      driver,
    });
    await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: f.newRoot,
    });
    const tombstone = await readDeploymentRetirement(f.stateRoot, IDENTITY);
    if (!tombstone || tombstone.completedAt === null) {
      throw new Error('expected completed tombstone');
    }

    const handoff: RetiredDeploymentHandoff = RetiredDeploymentHandoffSchema.parse({
      schema: 'retired-deployment-handoff/v1',
      identity: IDENTITY,
      runtimeRoot: f.newRoot,
      retiredRuntimeRoot: f.oldRoot,
      retiredReleaseSha: SHA_PREV,
      retirement: {
        revision: tombstone.revision,
        startedAt: tombstone.startedAt,
        completedAt: tombstone.completedAt,
        reason: tombstone.reason,
        dataRemoved: tombstone.dataRemoved,
        receiptDigest: canonicalDigest(tombstone),
      },
      nodeTarget: { mode: 'local' },
    });

    const handoffFile = path.join(f.root, 'retired-handoff.json');
    await writeFile(handoffFile, `${JSON.stringify(handoff)}\n`);
    await chmod(handoffFile, 0o644);

    // 3. Group/world readable handoff file refused!
    await expect(
      readRetiredDeploymentHandoff({
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: handoffFile },
      }),
    ).rejects.toThrow('group or world permissions');

    await chmod(handoffFile, 0o600);
    // 4. Wrong expectedIdentity refused!
    await expect(
      resolveDeploymentPredecessorCommit({
        expectedIdentity: { ...IDENTITY, projectId: 'other-project' },
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: handoffFile },
        readLive: async () => SHA_NEXT,
        localLocation: location,
      }),
    ).rejects.toThrow('retired-deployment-handoff-identity-mismatch');

    // 5. Missing file and symlink handoff file refused!
    await expect(
      readRetiredDeploymentHandoff({
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: absentPath(f.root, 'missing.json') },
      }),
    ).rejects.toThrow();
    const handoffLink = path.join(f.root, 'retired-handoff-link.json');
    await symlink(handoffFile, handoffLink);
    await expect(
      readRetiredDeploymentHandoff({
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: handoffLink },
      }),
    ).rejects.toThrow('retired-deployment-handoff-not-regular-file');

    // 5b. expectedSshHost mismatches local handoff target!
    await expect(
      readRetiredDeploymentHandoff({
        env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: handoffFile },
        expectedSshHost: 'prod-node',
      }),
    ).rejects.toThrow('retired-deployment-handoff-target-mismatch');

    // 6. Valid verified handoff succeeds even when live HTTP returns 502.
    const resolved = await resolveDeploymentPredecessorCommit({
      expectedIdentity: IDENTITY,
      expectedRuntimeRoot: f.newRoot,
      env: { [RETIRED_DEPLOYMENT_HANDOFF_ENV]: handoffFile },
      readLive: async () => {
        throw new Error('HTTP 502');
      },
      localLocation: location,
    });
    expect(resolved).toMatchObject({
      commit: SHA_PREV,
      source: 'retired-handoff',
    });

    // 7. Re-registering deployment in catalog immediately invalidates the old handoff!
    await registerActiveDeployment(f, f.newRoot, SHA_NEXT);
    await expect(
      verifyRetiredDeploymentHandoff(handoff, {
        expectedIdentity: IDENTITY,
        expectedRuntimeRoot: f.newRoot,
        localLocation: location,
      }),
    ).rejects.toThrow('retired-deployment-handoff-not-retired');
    expect(
      canonicalJson(
        resolved.source === 'retired-handoff' ? resolved.handoff.identity : IDENTITY,
      ),
    ).toBe(canonicalJson(IDENTITY));
  });

  test('apps deployment-retirement-state reports corrupt state with exit 1, command satisfaction ignores handoff env, and gate waves strip ambient handoff', async () => {
    const f = await setupNodeFixture('ret-corrupt-');
    await writeFile(path.join(f.stateRoot, 'deployment-roots.json'), '{not-valid-json\n');
    const out: string[] = [];
    const exit = await runHostAppsCli({
      args: [
        'deployment-retirement-state',
        IDENTITY.projectId,
        IDENTITY.deploymentId,
        IDENTITY.environment,
        '--json',
      ],
      deploymentRootLocation: {
        stateRoot: f.stateRoot,
        catalogFile: f.catalogFile,
        observationStateRoot: f.observationStateRoot,
        profileFile: f.profileFile,
      },
      write: (line) => out.push(line),
    });
    expect(exit).toBe(1);
    expect(JSON.parse(out.join(''))).toMatchObject({
      status: 'corrupt',
      identity: IDENTITY,
    });

    // executionDigest ignores DEVKIT_RETIRED_DEPLOYMENT_HANDOFF so relocation handoff never invalidates command witnesses.
    const witnessBase: StageOperatorInput = {
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: f.root,
      timeoutMs: 10_000,
      descendants: 'terminate-after-leader',
      output: 'operator',
    };
    const witness = await runCommandWithWitness({
      ...witnessBase,
      env: {
        [RETIRED_DEPLOYMENT_HANDOFF_ENV]: path.join(f.root, 'a.json'),
        [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: f.root,
      },
    });
    expect(
      commandWasExecuted(
        {
          ...witnessBase,
          env: {
            [RETIRED_DEPLOYMENT_HANDOFF_ENV]: undefined,
            [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: undefined,
          },
        },
        [witness],
      ),
    ).toBe(true);

    // runGateWaves strips genuinely set ambient handoff variables when env omits them.
    const gateWavesModule = path.resolve(import.meta.dir, '../src/plan/gate-waves.ts');
    const seenFile = path.join(f.root, 'gate-env.txt');
    const forgedAmbientHandoff = path.join(f.root, 'ambient-forged-handoff.json');
    const innerScript = `await Bun.write(${JSON.stringify(seenFile)}, JSON.stringify({ handoff: Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_ENV)}] ?? null, repo: Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV)}] ?? null }))`;
    const stripRun = await runProcess(
      [
        process.execPath,
        '-e',
        [
          `import { runGateWaves } from ${JSON.stringify(gateWavesModule)};`,
          'await runGateWaves({',
          `  projectRoot: ${JSON.stringify(f.root)},`,
          '  batches: [[{',
          "    id: 'check-strip',",
          "    phase: 'validate',",
          '    dependsOn: [],',
          '    command: {',
          `      executable: ${JSON.stringify(process.execPath)},`,
          `      args: ['-e', ${JSON.stringify(innerScript)}],`,
          '    },',
          '  }]],',
          '});',
        ].join('\n'),
      ],
      f.root,
      {
        environmentWith: {
          [RETIRED_DEPLOYMENT_HANDOFF_ENV]: forgedAmbientHandoff,
          [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: f.root,
        },
      },
    );
    expect(stripRun.exitCode, stripRun.stderr).toBe(0);
    expect(JSON.parse(await Bun.file(seenFile).text())).toEqual({
      handoff: null,
      repo: null,
    });
  });

  test('scopes materialized handoffs to repositoryRoot, supports omitted runtimeRoot probing, and honors retiredHandoff omit on gate steps', async () => {
    const f = await setupNodeFixture('ret-scope-');
    await registerActiveDeployment(f, f.oldRoot, SHA_PREV);
    const location = {
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
    };

    // Active deployment still returns null when runtimeRoot is omitted.
    expect(
      await probeRetiredDeploymentHandoff({
        identity: IDENTITY,
        target: { mode: 'local', localLocation: location },
      }),
    ).toBeNull();

    const driver = await createInstalledDeploymentRetirementDriver({
      profileFile: f.profileFile,
      catalogFile: f.catalogFile,
      stateRoot: f.stateRoot,
      includeRoot: null,
    });
    await retireDeployment({
      stateRoot: f.stateRoot,
      identity: IDENTITY,
      reason: 'relocate node-assigned root',
      driver,
    });
    await relocateDeploymentRoot({
      stateRoot: f.stateRoot,
      catalogFile: f.catalogFile,
      observationStateRoot: f.observationStateRoot,
      profileFile: f.profileFile,
      identity: IDENTITY,
      targetRuntimeRoot: f.newRoot,
    });

    // Omitting runtimeRoot adopts the node-assigned root from deployment-roots.json.
    const probed = await probeRetiredDeploymentHandoff({
      identity: IDENTITY,
      target: { mode: 'local', localLocation: location },
    });
    expect(probed).not.toBeNull();
    expect(probed?.runtimeRoot).toBe(f.newRoot);
    expect(probed?.retiredReleaseSha).toBe(SHA_PREV);

    const gatedRepo = path.join(f.root, 'gated-repo');
    const gatedRepoLink = path.join(f.root, 'gated-repo-link');
    const syntheticRepo = path.join(f.root, 'synthetic-test-repo');
    await mkdir(gatedRepo, { recursive: true });
    await mkdir(syntheticRepo, { recursive: true });
    await symlink(gatedRepo, gatedRepoLink);

    await withMaterializedRetiredHandoff(
      probed,
      async (handoffEnv) => {
        expect(handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_ENV]).toBeDefined();
        expect(handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]).toBeDefined();

        // Different repositoryRoot -> ignored (returns null / falls back to live path).
        expect(
          await readRetiredDeploymentHandoff({
            env: handoffEnv,
            repositoryRoot: syntheticRepo,
          }),
        ).toBeNull();
        const syntheticPredecessor = await resolveDeploymentPredecessorCommit({
          expectedIdentity: IDENTITY,
          repositoryRoot: syntheticRepo,
          env: handoffEnv,
          readLive: async () => SHA_NEXT,
          localLocation: location,
        });
        expect(syntheticPredecessor).toEqual({ commit: SHA_NEXT, source: 'live' });

        // Matching repositoryRoot (including through a symlink) -> accepted and verified.
        const matched = await readRetiredDeploymentHandoff({
          env: handoffEnv,
          repositoryRoot: gatedRepoLink,
        });
        expect(matched?.retiredReleaseSha).toBe(SHA_PREV);

        // Malformed relative repositoryRoot env var -> fails closed.
        await expect(
          readRetiredDeploymentHandoff({
            env: {
              ...handoffEnv,
              [RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV]: 'relative/path',
            },
            repositoryRoot: gatedRepo,
          }),
        ).rejects.toThrow('retired-deployment-handoff-invalid-repository-root');

        // runGateWaves auto-scopes to projectRoot and honors retiredHandoff: 'omit' per step.
        const gateWavesModule = path.resolve(
          import.meta.dir,
          '../src/plan/gate-waves.ts',
        );
        const inheritFile = path.join(f.root, 'inherit-env.json');
        const omitFile = path.join(f.root, 'omit-env.json');
        const writeEnvScript = (dest: string) =>
          `await Bun.write(${JSON.stringify(dest)}, JSON.stringify({ handoff: Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_ENV)}] ?? null, repo: Bun.env[${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV)}] ?? null }))`;
        const waveRun = await runProcess(
          [
            process.execPath,
            '-e',
            [
              `import { runGateWaves } from ${JSON.stringify(gateWavesModule)};`,
              'await runGateWaves({',
              `  projectRoot: ${JSON.stringify(gatedRepo)},`,
              `  env: { ${JSON.stringify(RETIRED_DEPLOYMENT_HANDOFF_ENV)}: ${JSON.stringify(handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_ENV])} },`,
              '  batches: [[',
              '    {',
              "      id: 'artifact-gate',",
              "      phase: 'validate',",
              '      dependsOn: [],',
              '      command: {',
              `        executable: ${JSON.stringify(process.execPath)},`,
              `        args: ['-e', ${JSON.stringify(writeEnvScript(inheritFile))}],`,
              '      },',
              '    },',
              '    {',
              "      id: 'unit-tests',",
              "      phase: 'validate',",
              '      dependsOn: [],',
              "      retiredHandoff: 'omit',",
              '      command: {',
              `        executable: ${JSON.stringify(process.execPath)},`,
              `        args: ['-e', ${JSON.stringify(writeEnvScript(omitFile))}],`,
              '      },',
              '    },',
              '  ]],',
              '});',
            ].join('\n'),
          ],
          gatedRepo,
        );
        expect(waveRun.exitCode, waveRun.stderr).toBe(0);
        expect(JSON.parse(await Bun.file(inheritFile).text())).toEqual({
          handoff: handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_ENV],
          repo: handoffEnv[RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV],
        });
        expect(JSON.parse(await Bun.file(omitFile).text())).toEqual({
          handoff: null,
          repo: null,
        });
      },
      { repositoryRoot: gatedRepo },
    );
  });
});
