import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigestPure } from '../../src/canonical-digest-pure.ts';
import {
  ActiveRuntimeManifestEntrySchema,
  ActiveRuntimeManifestSetSchema,
} from '../src/contract/active-runtime-manifest.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { readProcessBindings } from '../src/host-apps/binding-projection.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsCpuSampler } from '../src/host-apps/row-projection.ts';
import { createHostAppsSnapshotReader } from '../src/host-apps/snapshot.ts';
import { verifyCompatibleRuntimeManifestInventory } from '../src/node/read/compatible-runtime-manifest-inventory.ts';
import { createActiveRuntimeManifestInventoryReader } from '../src/read-only/active-runtime-manifest-inventory.ts';
import {
  activeRuntimeManifestSetPath,
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../src/runtime/manifest-registry.ts';

const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

function buildManifest(projectId: string, releaseSha: string) {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId,
      deploymentId: 'primary',
      environment: 'production',
    },
    repositoryId: `example/${projectId}`,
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
        id: 'frontend',
        kind: 'systemd',
        unit: `${projectId}-frontend.service`,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        operator: {
          app: projectId,
          process: `${projectId}-frontend`,
          log: { kind: 'journal' },
          boot: {
            unitFragmentSha256: 'c'.repeat(64),
            executable: 'dist/server.js',
            cwd: 'packages/frontend',
            environmentFile: '.env',
            probe: {
              kind: 'http',
              url: 'http://127.0.0.1:3000/health',
              timeoutMs: 5_000,
            },
          },
        },
      },
    ],
    routes: [],
  });
}

function buildFutureActivationSet(runtimeRoot: string, releaseSha: string) {
  const releaseRoot = path.join(runtimeRoot, 'releases', releaseSha);
  const stateRoot = path.join(runtimeRoot, 'state');
  const generationContent = {
    schema: 'runtime-generation/v1',
    sha: releaseSha,
    declarationDigest: 'd'.repeat(64),
    releaseRoot,
    stateRoot,
    databaseNames: [],
    managedIdentity: false,
    process: {
      name: 'future-app-frontend',
      cwd: 'packages/frontend',
      executable: 'packages/frontend/dist/server.js',
      outputs: ['packages/frontend/.next'],
      runtimeStatePaths: [],
      stateRootEnv: [],
      statePathsEnv: {},
      portEnv: ['PORT'],
      environment: { NODE_ENV: 'production' },
      logs: {
        out: 'logs/frontend-out.log',
        error: 'logs/frontend-error.log',
        combined: 'logs/frontend-combined.log',
      },
      futureSkewRetention: { generations: 2, immutablePrefix: '_next/static' },
    },
    boot: {
      executable: path.join(releaseRoot, 'packages/frontend/dist/server.js'),
      args: ['start'],
      cwd: path.join(releaseRoot, 'packages/frontend'),
      futureBootOption: 'warm-preload',
    },
    futureGenerationNote: 'from-newer-engine',
  };
  const runtimeGeneration = {
    ...generationContent,
    digest: canonicalDigestPure(generationContent),
  };
  const binding = {
    sha: releaseSha,
    releaseRoot,
    outputs: { 'packages/frontend/.next': 'e'.repeat(64) },
    runtimeGeneration,
    futureBindingMeta: { schema: 2 },
  };
  const activationContent = {
    schema: 'activation-set/v1',
    logicalReleaseSha: releaseSha,
    bindings: { 'future-app-frontend': binding },
    futureActivationStamp: 1,
  };
  return {
    binding,
    activationSet: {
      ...activationContent,
      digest: canonicalDigestPure(activationContent),
    },
  };
}

function runningDriver(workingDirectory?: string): HostAppsDriver {
  return {
    observe: async (unit) => ({
      unit,
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      result: 'success',
      pid: 4242,
      invocationId: '1'.repeat(32),
      restarts: 0,
      activeEnterTimestampMonotonic: 10_000_000,
      cpuUsageNSec: 500_000_000n,
      memoryCurrentBytes: 64 * 1024 * 1024,
      memoryPeakBytes: 96 * 1024 * 1024,
      memoryHighBytes: 128 * 1024 * 1024,
      memoryLimitBytes: 256 * 1024 * 1024,
      cpuQuotaPercent: 50,
      tasksCurrent: 8,
      ...(workingDirectory ? { workingDirectory } : {}),
    }),
    restart: async () => {},
    journal: async () => ({ status: 'unavailable' }),
    proveBoot: async () => true,
    start: async () => {},
    probe: async () => true,
  };
}

describe('active runtime registry forward compatibility', () => {
  test('reads digest-sealed additive fields written by a newer release engine and rejects tampering fail-closed', async () => {
    const root = await tempRoot('devkit-active-registry-forward-');
    const runtimeRoot = path.join(root, 'future-app');
    const releaseRoot = path.join(runtimeRoot, 'releases', SHA);
    const manifest = buildManifest('future-app', SHA);
    const manifestSource = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestFile = path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
    await mkdir(path.dirname(manifestFile), { recursive: true });
    await writeFile(manifestFile, manifestSource);

    const { binding, activationSet } = buildFutureActivationSet(runtimeRoot, SHA);
    const activeEntry = {
      identity: manifest.identity,
      releaseSha: SHA,
      manifestSha256: digestRuntimeManifestSource(manifestSource),
      activatedAt: '2026-12-19T12:03:57.542Z',
      activationSet,
      rollbackReleaseSha: null,
    };
    const activeRegistry = {
      schema: 'active-runtime-manifest-set/v1',
      manifests: [activeEntry],
      transitions: [],
    };
    const registryFile = activeRuntimeManifestSetPath(runtimeRoot);
    await mkdir(path.dirname(registryFile), { recursive: true });
    await writeFile(registryFile, `${JSON.stringify(activeRegistry, null, 2)}\n`);
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        processActivation: { bindings: { 'future-app-frontend': binding } },
      }),
    );

    /* Strict writer schemas still refuse undeclared additive fields on newly authored entries. */
    expect(ActiveRuntimeManifestEntrySchema.safeParse(activeEntry).success).toBe(false);
    expect(ActiveRuntimeManifestSetSchema.safeParse(activeRegistry).success).toBe(false);

    /* Positive control: active inventory, registry reader, compatible verifier, binding reader, and snapshot all succeed. */
    const inventory = await createActiveRuntimeManifestInventoryReader({ runtimeRoot })();
    expect(inventory.status).toBe('ok');
    if (inventory.status !== 'ok') throw new Error('expected ok inventory');
    expect(inventory.deployments).toHaveLength(1);
    expect(inventory.deployments[0]?.activationSet?.digest).toBe(activationSet.digest);
    expect(verifyCompatibleRuntimeManifestInventory(inventory).status).toBe('ok');

    const registryRead = await readActiveRuntimeManifestSet(runtimeRoot);
    expect(registryRead.manifests[0]?.activationSet?.digest).toBe(activationSet.digest);

    const bindings = await readProcessBindings({ runtimeRoot, activeReleaseSha: SHA });
    expect(bindings?.['future-app-frontend']?.outputs).toEqual({
      'packages/frontend/.next': 'e'.repeat(64),
    });

    const catalogFile = path.join(root, 'node', 'catalog.json');
    await registerHostAppsDeployment({ catalogFile, runtimeRoot, manifest });
    const snapshotReader = createHostAppsSnapshotReader({
      catalogFile,
      now: () => new Date('2026-12-19T12:05:00.000Z'),
      driver: runningDriver(path.join(releaseRoot, 'packages/frontend')),
      readUptimeSeconds: async () => 120,
      cpu: createHostAppsCpuSampler({
        nowMs: () => Date.now(),
        maxSampleIntervalMs: 60_000,
      }),
      certificates: undefined,
    });
    const snapshot = await snapshotReader();
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.rows[0]?.state).toBe('running');
    expect(snapshot.rows[0]?.binding?.status).toBe('verified');
    expect(snapshot.rows[0]?.activationSet?.digest).toBe(activationSet.digest);

    /* Negative control 1: tampering an unknown additive process field without updating its digest fails closed. */
    const tamperedGeneration = structuredClone(activeRegistry);
    const tamperedProc =
      tamperedGeneration.manifests[0]?.activationSet.bindings['future-app-frontend']
        .runtimeGeneration.process;
    if (!tamperedProc) throw new Error('missing fixture process');
    tamperedProc.futureSkewRetention = {
      generations: 99,
      immutablePrefix: '_next/static',
    };
    await writeFile(registryFile, `${JSON.stringify(tamperedGeneration, null, 2)}\n`);
    expect(
      (await createActiveRuntimeManifestInventoryReader({ runtimeRoot })()).status,
    ).toBe('corrupt-registry');
    await expect(readActiveRuntimeManifestSet(runtimeRoot)).rejects.toThrow(
      'Runtime generation digest differs',
    );

    /* Negative control 2: tampering an additive field at the activation-set level also fails closed. */
    const tamperedActivation = structuredClone(activeRegistry);
    const tamperedSet = tamperedActivation.manifests[0]?.activationSet;
    if (!tamperedSet) throw new Error('missing fixture activationSet');
    tamperedSet.futureActivationStamp = 999;
    await writeFile(registryFile, `${JSON.stringify(tamperedActivation, null, 2)}\n`);
    expect(
      (await createActiveRuntimeManifestInventoryReader({ runtimeRoot })()).status,
    ).toBe('corrupt-registry');

    /* Negative control 3: tampering .release.json binding digest makes readProcessBindings refuse it. */
    const tamperedBinding = structuredClone(binding);
    tamperedBinding.runtimeGeneration.process.futureSkewRetention = {
      generations: 99,
      immutablePrefix: '_next/static',
    };
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        processActivation: { bindings: { 'future-app-frontend': tamperedBinding } },
      }),
    );
    expect(await readProcessBindings({ runtimeRoot, activeReleaseSha: SHA })).toBeNull();
  });

  test('isolates one corrupt deployment registry in errors[] while keeping healthy deployments observable', async () => {
    const root = await tempRoot('devkit-catalog-isolation-');
    const healthyRoot = path.join(root, 'healthy-app');
    const brokenRoot = path.join(root, 'broken-app');
    const healthyManifest = buildManifest('healthy-app', SHA);
    const brokenManifest = buildManifest('broken-app', OTHER_SHA);
    const healthySource = `${JSON.stringify(healthyManifest, null, 2)}\n`;
    const brokenSource = `${JSON.stringify(brokenManifest, null, 2)}\n`;

    const healthyManifestFile = path.join(
      healthyRoot,
      'releases',
      SHA,
      RUNTIME_MANIFEST_RELATIVE_PATH,
    );
    await mkdir(path.dirname(healthyManifestFile), { recursive: true });
    await writeFile(healthyManifestFile, healthySource);
    const healthyRegistryFile = activeRuntimeManifestSetPath(healthyRoot);
    await mkdir(path.dirname(healthyRegistryFile), { recursive: true });
    await writeFile(
      healthyRegistryFile,
      `${JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: healthyManifest.identity,
            releaseSha: SHA,
            manifestSha256: digestRuntimeManifestSource(healthySource),
            activatedAt: '2026-12-19T12:00:00.000Z',
            activationSet: null,
            rollbackReleaseSha: null,
          },
        ],
        transitions: [],
      })}\n`,
    );

    const brokenManifestFile = path.join(
      brokenRoot,
      'releases',
      OTHER_SHA,
      RUNTIME_MANIFEST_RELATIVE_PATH,
    );
    await mkdir(path.dirname(brokenManifestFile), { recursive: true });
    await writeFile(brokenManifestFile, brokenSource);
    const brokenRegistryFile = activeRuntimeManifestSetPath(brokenRoot);
    await mkdir(path.dirname(brokenRegistryFile), { recursive: true });
    await writeFile(brokenRegistryFile, '{corrupt-json\n');

    const catalogFile = path.join(root, 'node', 'catalog.json');
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: healthyRoot,
      manifest: healthyManifest,
    });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: brokenRoot,
      manifest: brokenManifest,
    });

    const snapshot = await createHostAppsSnapshotReader({
      catalogFile,
      now: () => new Date('2026-12-19T12:05:00.000Z'),
      driver: runningDriver(),
      readUptimeSeconds: async () => 120,
      cpu: createHostAppsCpuSampler({
        nowMs: () => Date.now(),
        maxSampleIntervalMs: 60_000,
      }),
      certificates: undefined,
    })();

    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.errors).toEqual([
      { deployment: 'broken-app/primary/production', outcome: 'corrupt-registry' },
    ]);
    const healthyRow = snapshot.rows.find((r) => r.identity.projectId === 'healthy-app');
    const brokenRow = snapshot.rows.find((r) => r.identity.projectId === 'broken-app');
    expect(healthyRow?.state).toBe('running');
    expect(healthyRow?.incident).toBeNull();
    expect(brokenRow?.state).toBe('observer-unknown');
    expect(brokenRow?.incident).toBe('corrupt-registry');
  });
});
