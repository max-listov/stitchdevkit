import { expect, test } from 'bun:test';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import { withHostAppProductRelease } from '../src/host-apps/product-release.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';

const currentSha = 'a'.repeat(40);
const retainedSha = 'b'.repeat(40);
const digest = 'c'.repeat(64);
const shared = 'scripts/start.ts';

function fixture() {
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'sample',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: currentSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: ['web', 'mini'].map((id) => ({
      kind: 'systemd',
      id,
      unit: `sample-${id}.service`,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      operator: { app: 'sample', process: `sample-${id}` },
    })),
    productRelease: {
      release: {
        schema: 'product-release/v1',
        unit: {
          id: 'sample',
          kind: 'application',
          manifest: 'package.json',
          changelog: 'CHANGELOG.md',
          tagPrefix: 'v',
          shippingPaths: ['src'],
          targets: ['linux-x64'],
          members: [],
          zeroMajorBreaking: 'minor',
        },
        version: '1.2.3',
        tag: 'v1.2.3',
        identity: computeReleaseIdentity({ sha: currentSha, buildInputFingerprints: {} }),
        shippingDigest: digest,
        notes: 'Publish Web and keep the previous mini application.',
        impact: { kind: 'patch', audience: [], migration: '' },
      },
      artifacts: [
        {
          target: 'linux-x64',
          platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
          outputs: {
            [shared]: {
              processes: {
                'sample-web': { sha: currentSha, digest },
                'sample-mini': { sha: retainedSha, digest },
              },
            },
          },
        },
      ],
      publishedAt: '2026-10-08T03:00:00.000Z',
    },
  });
  const row = (id: string, sha: string) =>
    HostAppRowSchema.parse({
      identity: { ...manifest.identity, targetId: id },
      management: 'release',
      selector: `sample-${id}`,
      alias: 'sample',
      process: id,
      state: 'running',
      incident: null,
      releaseSha: sha,
      activeReleaseSha: currentSha,
      binding: {
        status: 'verified',
        releaseSha: sha,
        releaseRoot: `/opt/releases/${sha}`,
        outputs: { [shared]: digest },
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
  return { manifest, web: row('web', currentSha), mini: row('mini', retainedSha) };
}

test('short target labels join process-scoped mixed generations through the declared runtime name', () => {
  const { manifest, web, mini } = fixture();
  for (const row of [web, mini]) {
    const projected = withHostAppProductRelease(row, [manifest]);
    expect(projected.state).toBe('running');
    expect(projected.productRelease?.version).toBe('1.2.3');
  }
  expect(
    withHostAppProductRelease({ ...web, process: 'any-display-label' }, [manifest]).state,
  ).toBe('running');
});

test('a wrong SHA, digest, foreign process or missing output refuses the join', () => {
  const { manifest, web, mini } = fixture();
  for (const row of [
    HostAppRowSchema.parse({
      ...web,
      binding: { ...web.binding, releaseSha: retainedSha },
    }),
    HostAppRowSchema.parse({
      ...web,
      binding: { ...web.binding, outputs: { [shared]: 'd'.repeat(64) } },
    }),
    HostAppRowSchema.parse({
      ...mini,
      identity: { ...mini.identity, targetId: 'foreign' },
    }),
    HostAppRowSchema.parse({
      ...web,
      binding: { ...web.binding, outputs: { 'missing.js': digest } },
    }),
  ]) {
    const projected = withHostAppProductRelease(row, [manifest]);
    expect(projected.state).toBe('degraded');
    expect(projected.incident).toStartWith('product-release-binding-mismatch:');
    expect(projected.productRelease).toBeUndefined();
  }
  expect(
    withHostAppProductRelease(
      HostAppRowSchema.parse({
        ...web,
        binding: { ...web.binding, outputs: { [shared]: 'd'.repeat(64) } },
      }),
      [manifest],
    ).incident,
  ).toBe(`product-release-binding-mismatch:output-digest-mismatch:sample-web:${shared}`);
  const foreign = ProductionRuntimeManifestSchema.parse({
    ...manifest,
    targets: manifest.targets.map((target) => ({
      ...target,
      operator: { app: 'sample', process: 'sample-foreign' },
    })),
  });
  expect(withHostAppProductRelease(web, [foreign]).state).toBe('degraded');
});

test('systemd operator process names use the same composition identity', () => {
  const { manifest, web } = fixture();
  const systemd = ProductionRuntimeManifestSchema.parse({
    ...manifest,
    targets: manifest.targets.map((target) => ({
      kind: 'systemd',
      id: target.id,
      unit: `sample-${target.id}.service`,
      lifecycle: target.lifecycle,
      criticality: target.criticality,
      probes: [],
      resourceBudget: target.kind === 'static' ? undefined : target.resourceBudget,
      operator: {
        app: 'sample',
        process: `sample-${target.id}`,
        log: { kind: 'journal' },
      },
    })),
  });
  expect(withHostAppProductRelease(web, [systemd]).productRelease?.version).toBe('1.2.3');
});

test('docker joins use the declared container name rather than the display target', () => {
  const { manifest, web } = fixture();
  const containerManifest = ProductionRuntimeManifestSchema.parse({
    ...manifest,
    targets: [
      {
        kind: 'docker',
        id: 'web',
        containerName: 'sample-web',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
  });
  expect(
    withHostAppProductRelease(web, [containerManifest]).productRelease?.version,
  ).toBe('1.2.3');
});
