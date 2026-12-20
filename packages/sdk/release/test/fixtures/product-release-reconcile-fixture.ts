import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import type { OutputPreviousBuildAssetDigest } from '../../src/contract/previous-build-assets-contract.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../../src/contract/runtime-manifest.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { runRelease } from '../../src/engine/release.ts';
import { HostAppRowSchema } from '../../src/host-apps/contract.ts';
import type { HostAppsDriver } from '../../src/host-apps/driver-contract.ts';
import { createHostAppsCpuSampler } from '../../src/host-apps/row-projection.ts';
import { createHostAppsSnapshotReader } from '../../src/host-apps/snapshot.ts';
import { BoundedStatFingerprintCache } from '../../src/host-apps/stat-fingerprint-cache.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { initializeProductReleaseRegistry } from '../../src/product/product-release-registry.ts';
import { computeReleaseIdentity } from '../../src/release/identity.ts';
import { ReleaseUnitSchema } from '../../src/release/unit-contract.ts';
import { fixtureReleasePlan } from '../project-fixture.ts';
import { manifestReleaseFixture } from '../runtime-manifest-fixture.ts';
import { boundReleaseProject } from './bound-release-project.ts';

export const FIXTURE_ASSETS = 'site/_assets';
export const RawJsonRecordSchema = z.record(z.string(), z.unknown());

const CHUNK_LINE =
  "await Bun.write('site/_assets/chunk-' + (await Bun.file('chunk-name.txt').text()).trim() + '.js', 'chunk of ' + (await Bun.file('chunk-name.txt').text()).trim());";

function runningDriver(workingDirs: Record<string, string | null>): HostAppsDriver {
  return {
    observe: async (unit) => {
      if (!(unit in workingDirs)) throw new Error(`unexpected unit: ${unit}`);
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        result: 'success',
        pid: 4242,
        restarts: 0,
        activeEnterTimestampMonotonic: 1_000_000,
        cpuUsageNSec: 0n,
        memoryCurrentBytes: 1024,
        memoryPeakBytes: 1024,
        memoryHighBytes: null,
        memoryLimitBytes: 16 * 1_048_576,
        cpuQuotaPercent: 25,
        tasksCurrent: 1,
        workingDirectory: workingDirs[unit] ?? null,
      };
    },
    restart: async () => {},
    journal: async () => ({ status: 'unavailable' }),
    proveBoot: async () => true,
    start: async () => {},
    probe: async () => true,
  };
}

export function makeSnapshotReader(
  catalogFile: string,
  workingDirs: Record<string, string | null>,
) {
  return createHostAppsSnapshotReader({
    catalogFile,
    now: () => new Date('2026-12-18T12:00:00.000Z'),
    driver: runningDriver(workingDirs),
    readUptimeSeconds: async () => 600,
    cpu: createHostAppsCpuSampler({
      nowMs: () => Date.now(),
      maxSampleIntervalMs: 60_000,
    }),
    certificates: undefined,
  });
}

export async function commitVersion(
  root: string,
  version: string,
  chunk: string,
): Promise<string> {
  const build = path.join(root, 'scripts/build.ts');
  const buildSource = await readFile(build, 'utf8');
  if (!buildSource.includes(CHUNK_LINE)) {
    await writeFile(build, `${buildSource}\n${CHUNK_LINE}\n`);
  }
  await writeFile(path.join(root, 'chunk-name.txt'), `${chunk}\n`);
  const pkg = RawJsonRecordSchema.parse(
    await Bun.file(path.join(root, 'package.json')).json(),
  );
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      ...pkg,
      version,
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    `## ${version}\n\nShip chunk ${chunk} for reconciliation verification.\n`,
  );
  await git(
    root,
    'add',
    'scripts/build.ts',
    'chunk-name.txt',
    'package.json',
    'CHANGELOG.md',
  );
  await git(root, 'commit', '-m', `release ${version}`);
  await git(root, 'tag', `v${version}`);
  await git(root, 'push', 'origin', 'main', `v${version}`);
  return git(root, 'rev-parse', 'HEAD');
}

export async function createProductFixture() {
  const fixture = await manifestReleaseFixture();
  const registryFile = path.join(fixture.root, 'products.json');
  await initializeProductReleaseRegistry(registryFile);
  const proc = fixture.project.processes.at(0);
  if (!proc) throw new Error('fixture process required');
  const catalogFile = path.join(fixture.root, 'node-state', 'catalog.json');
  const project = boundReleaseProject({
    ...fixture.project,
    retainedReleases: 4,
    processes: [
      {
        ...proc,
        outputs: ['build-output', 'site'],
        previousBuildAssets: [FIXTURE_ASSETS],
      },
    ],
    processSupervisor: {
      ...fixture.project.processSupervisor,
      runtimeBindings: {
        kind: 'systemd',
        processes: { 'fixture-api': { unit: 'fixture-api.service' } },
      },
    },
    productRelease: {
      unit: ReleaseUnitSchema.parse({
        id: 'fixture',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['scripts', 'bun.lock', 'chunk-name.txt'],
        targets: ['linux-x64'],
        members: [],
        zeroMajorBreaking: 'minor',
      }),
      registryFile,
      target: 'linux-x64',
    },
    runtimeManifest: {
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
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: ['health'],
          resourceBudget: { memoryMb: 16, cpuPercent: 25 },
          operator: { app: 'fixture', process: 'fixture-api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  const plan = ComponentReleasePlanSchema.parse({
    ...fixtureReleasePlan,
    probes: ['health'],
    outputs: ['build-output', 'site'],
    processOutputs: { 'fixture-api': ['build-output', 'site'] },
  });
  const release = async (
    version: string,
    chunk: string,
    command: 'bootstrap' | 'auto',
  ) => {
    const sha = await commitVersion(fixture.publisherRoot, version, chunk);
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command,
      sha,
      project,
      plan,
      nodeStateRoot: path.dirname(catalogFile),
      invocationId: crypto.randomUUID(),
    });
    await runRelease(options);
    return options;
  };
  return {
    fixture,
    project,
    plan,
    catalogFile,
    registryFile,
    release,
    layoutOf: createReleaseLayout,
  };
}

export function buildSealedGeneration(input: {
  sha: string;
  declarationDigest: string;
  releaseRoot: string;
  stateRoot: string;
  name: string;
  previousBuildAssets?: string[];
  runtimeStatePaths?: string[];
  extra?: Record<string, unknown>;
}) {
  const content = {
    schema: 'runtime-generation/v1',
    sha: input.sha,
    declarationDigest: input.declarationDigest,
    releaseRoot: input.releaseRoot,
    stateRoot: input.stateRoot,
    databaseNames: [],
    managedIdentity: false,
    process: {
      name: input.name,
      cwd: '.',
      executable: 'bin/run.js',
      outputs: ['site'],
      runtimeStatePaths: input.runtimeStatePaths ?? [],
      ...(input.previousBuildAssets
        ? { previousBuildAssets: input.previousBuildAssets }
        : {}),
      stateRootEnv: [],
      statePathsEnv: {},
      portEnv: [],
      logs: { out: 'o.log', error: 'e.log', combined: 'c.log' },
    },
    boot: {
      executable: path.join(input.releaseRoot, 'bin/run.js'),
      args: [],
      cwd: input.releaseRoot,
    },
    ...(input.extra ?? {}),
  };
  return { ...content, digest: canonicalDigestPure(content) };
}

export function buildManifestAndRow(input: {
  sha: string;
  fallbackDigest: string;
  projectId?: string;
  releaseRoot: string;
  builtDigests: string[];
  servedDigest: string;
  processName?: string;
}) {
  const projectId = input.projectId ?? 'demo';
  const processName = input.processName ?? 'web';
  const identity: ProductionRuntimeManifest['identity'] = {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity,
    releaseSha: input.sha,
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
        kind: 'systemd',
        id: processName,
        unit: `${projectId}-${processName}.service`,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
    productRelease: {
      release: {
        schema: 'product-release/v1',
        unit: {
          id: projectId,
          kind: 'application',
          manifest: 'package.json',
          changelog: 'CHANGELOG.md',
          tagPrefix: 'v',
          shippingPaths: ['src'],
          targets: input.builtDigests.map((_, index) => `target-${index}`),
          members: [],
          zeroMajorBreaking: 'minor',
        },
        version: '1.0.0',
        tag: 'v1.0.0',
        identity: computeReleaseIdentity({ sha: input.sha, buildInputFingerprints: {} }),
        shippingDigest: input.builtDigests[0] ?? input.fallbackDigest,
        notes: 'Publish application for observation edge tests.',
        impact: { kind: 'patch', audience: [], migration: '' },
      },
      artifacts: input.builtDigests.map((digest, index) => ({
        target: `target-${index}`,
        platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
        outputs: { site: { sha: input.sha, digest } },
      })),
      publishedAt: '2026-12-18T00:00:00.000Z',
    },
  });
  const row = HostAppRowSchema.parse({
    identity: { ...identity, targetId: processName },
    management: 'release',
    selector: `${projectId}-${processName}`,
    alias: projectId,
    process: processName,
    state: 'running',
    incident: null,
    releaseSha: input.sha,
    activeReleaseSha: input.sha,
    binding: {
      status: 'verified',
      releaseSha: input.sha,
      releaseRoot: input.releaseRoot,
      outputs: { site: input.servedDigest },
    },
    unit: null,
    pid: 1,
    uptimeMs: 1,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
  return { manifest, row };
}

export class CountingCache extends BoundedStatFingerprintCache<OutputPreviousBuildAssetDigest> {
  hits = 0;
  misses = 0;
  override get(key: string, fingerprint: string | null) {
    const result = super.get(key, fingerprint);
    if (result.hit) this.hits += 1;
    else this.misses += 1;
    return result;
  }
}
