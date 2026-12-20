import { expect, test } from 'bun:test';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import {
  describeHostAppRelease,
  withHostAppProductRelease,
} from '../src/host-apps/product-release.ts';
import { ProductPublicationSchema } from '../src/product/product-release-contract.ts';
import {
  type PublicationRunDeclaration,
  publicationEvent,
} from '../src/publication/observation.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';

const sha = 'a'.repeat(40);
const retainedSha = 'b'.repeat(40);
const digest = 'c'.repeat(64);
const publication = ProductPublicationSchema.parse({
  release: {
    schema: 'product-release/v1',
    unit: {
      id: 'example',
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
    identity: computeReleaseIdentity({ sha, buildInputFingerprints: {} }),
    shippingDigest: digest,
    notes: 'Add the compatible application response.',
    impact: { kind: 'minor', audience: [], migration: '' },
  },
  artifacts: [
    {
      target: 'linux-x64',
      platform: { os: 'linux', arch: 'x64', runtime: 'bun@1.3.14' },
      outputs: { 'backend.js': { sha: retainedSha, digest } },
    },
  ],
  publishedAt: '2026-09-12T10:00:00.000Z',
});
const manifest = ProductionRuntimeManifestSchema.parse({
  schema: 'runtime-manifest/v1',
  identity: {
    schemaVersion: 1,
    projectId: 'example',
    deploymentId: 'primary',
    environment: 'production',
  },
  releaseSha: sha,
  rollbackIdentity: null,
  productRelease: publication,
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
      id: 'backend',
      unit: 'example-backend.service',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 50 },
    },
  ],
});
const row = HostAppRowSchema.parse({
  identity: { ...manifest.identity, targetId: 'backend' },
  management: 'release',
  selector: 'example-backend',
  alias: 'example',
  process: 'backend',
  state: 'running',
  incident: null,
  releaseSha: retainedSha,
  activeReleaseSha: sha,
  binding: {
    status: 'verified',
    releaseSha: retainedSha,
    releaseRoot: `/opt/releases/${retainedSha}`,
    outputs: { 'backend.js': digest },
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

test('apps displays the composition version beside the actual retained component SHA', () => {
  const projected = withHostAppProductRelease(row, [manifest]);
  expect(projected.productRelease?.version).toBe('1.2.3');
  expect(describeHostAppRelease(projected)).toBe(`1.2.3 (${retainedSha.slice(0, 10)})`);
  expect(
    withHostAppProductRelease({ ...row, state: 'observer-unknown' }, [manifest])
      .productRelease,
  ).toBeUndefined();
  expect(
    withHostAppProductRelease({ ...row, binding: null }, [manifest]).productRelease,
  ).toBeUndefined();
  const changed = HostAppRowSchema.parse({
    ...row,
    binding: { ...row.binding, outputs: { 'backend.js': 'd'.repeat(64) } },
  });
  expect(withHostAppProductRelease(changed, [manifest]).productRelease).toBeUndefined();
  expect(withHostAppProductRelease(changed, [manifest]).state).toBe('degraded');
  expect(() =>
    ProductionRuntimeManifestSchema.parse({ ...manifest, releaseSha: retainedSha }),
  ).toThrow('manifest release SHA');
});

test('publication evidence travels in the existing event and refuses a contradictory SHA/version', () => {
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example',
      packageName: 'example',
      registry: 'internal-origin',
    },
    invocationId: crypto.randomUUID(),
    sha,
    version: '1.2.3',
    tag: 'v1.2.3',
    plannedStages: ['publish'],
    productRelease: publication,
  };
  const transition = {
    stage: 'publish',
    state: 'verified',
    transitionOrdinal: 1,
    occurredAt: '2026-09-12T10:00:00.000Z',
  };
  const event = publicationEvent({
    run,
    transition: { ...transition, state: 'verified' },
  });
  expect(event.payload.productRelease).toEqual(publication);
  expect(() =>
    publicationEvent({
      run: { ...run, sha: retainedSha },
      transition: { ...transition, state: 'verified' },
    }),
  ).toThrow('product-publication-event-identity-mismatch');
});
