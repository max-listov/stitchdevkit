import { describe, expect, test } from 'bun:test';
import { canonicalDigest } from 'stitchdevkit';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { verifyCompatibleRuntimeManifestInventory } from '../src/node/read/compatible-runtime-manifest-inventory.ts';
import { ActiveRuntimeManifestInventoryReadResultSchema } from '../src/read-only/active-runtime-manifest-inventory.ts';

const releaseSha = 'a'.repeat(40);
const identity = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'test',
};
const historicalManifest = {
  schema: 'runtime-manifest/v1',
  identity,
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
      id: 'worker',
      kind: 'pm2',
      processName: 'fixture',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['ready'],
      resourceBudget: { memoryMb: 128, cpuPercent: 50 },
    },
  ],
};

function inventory(
  manifest: unknown = historicalManifest,
  deploymentFields: Record<string, unknown> = {},
  schema = 'active-runtime-manifest-inventory/v1',
) {
  const deployments = [
    {
      activatedAt: '2026-08-24T00:00:00.000Z',
      manifestSha256: canonicalDigest(manifest),
      ...deploymentFields,
      manifest,
    },
  ];
  const transitions: unknown[] = [];
  return {
    status: 'ok',
    schema,
    revisionSha256: canonicalDigest({ schema, deployments, transitions }),
    sourceBytes: 512,
    deployments,
    transitions,
  };
}

describe('compatible runtime manifest inventory verification', () => {
  test('verifies the historical signed shape before applying reader defaults', () => {
    expect(canonicalDigest(historicalManifest)).toBe(
      '7d9b21fe59ffdfb63e938b15681e6342c93954b4fb48000c5f29ae3781fc8614',
    );
    expect(canonicalDigest({ ...historicalManifest, routes: [] })).toBe(
      'f4fe648b953122609ac1cb16791b082cc47319e9aa3c7546a3d89a33aca57aef',
    );
    expect(
      ProductionRuntimeManifestSchema.safeParse(historicalManifest).success,
    ).toBeTrue();
    expect(
      ActiveRuntimeManifestInventoryReadResultSchema.safeParse(
        inventory(historicalManifest),
      ).success,
    ).toBeFalse();

    const result = verifyCompatibleRuntimeManifestInventory(
      JSON.stringify(inventory(historicalManifest)),
    );
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.inventory.status !== 'ok') return;
    expect(result.inventory.deployments[0]).toMatchObject({
      activationSet: null,
      rollbackReleaseSha: null,
      manifest: { routes: [] },
    });
  });

  test('accepts the current generation and refuses manifest or revision tampering', () => {
    const currentManifest = { ...historicalManifest, routes: [] };
    const current = inventory(currentManifest, {
      activationSet: null,
      rollbackReleaseSha: null,
    });
    expect(verifyCompatibleRuntimeManifestInventory(current).status).toBe('ok');

    const manifestTampered = structuredClone(current);
    const tamperedDeployment = manifestTampered.deployments[0];
    const originalTarget = currentManifest.targets[0];
    if (!tamperedDeployment || !originalTarget) throw new Error('Fixture is incomplete');
    tamperedDeployment.manifest = {
      ...currentManifest,
      targets: [...currentManifest.targets, { ...originalTarget, id: 'other' }],
    };
    manifestTampered.revisionSha256 = canonicalDigest({
      schema: manifestTampered.schema,
      deployments: manifestTampered.deployments,
      transitions: manifestTampered.transitions,
    });
    expect(verifyCompatibleRuntimeManifestInventory(manifestTampered)).toMatchObject({
      status: 'digest-mismatch',
      scope: 'manifest',
      releaseSha,
    });

    const revisionTampered = {
      ...current,
      sourceBytes: 999,
      revisionSha256: 'f'.repeat(64),
    };
    expect(verifyCompatibleRuntimeManifestInventory(revisionTampered)).toMatchObject({
      status: 'digest-mismatch',
      scope: 'inventory',
    });
  });

  test('verifies additive bytes before naming unsupported fields and versions', () => {
    const additiveManifest = {
      ...historicalManifest,
      routes: [],
      futurePolicy: { retained: true },
    };
    expect(verifyCompatibleRuntimeManifestInventory(inventory(additiveManifest))).toEqual(
      {
        status: 'unsupported-fields',
        scope: 'manifest',
        paths: ['futurePolicy'],
        digestsVerified: true,
      },
    );

    const additiveInventory = inventory(historicalManifest, { futureProof: true });
    expect(verifyCompatibleRuntimeManifestInventory(additiveInventory)).toEqual({
      status: 'unsupported-fields',
      scope: 'inventory',
      paths: ['deployments.0.futureProof'],
      digestsVerified: true,
    });

    expect(
      verifyCompatibleRuntimeManifestInventory(
        inventory(historicalManifest, {}, 'active-runtime-manifest-inventory/v9'),
      ),
    ).toMatchObject({
      status: 'unsupported-version',
      scope: 'inventory',
      version: 'active-runtime-manifest-inventory/v9',
      digestsVerified: true,
    });

    const futureManifest = { ...historicalManifest, schema: 'runtime-manifest/v9' };
    expect(
      verifyCompatibleRuntimeManifestInventory(inventory(futureManifest)),
    ).toMatchObject({
      status: 'unsupported-version',
      scope: 'manifest',
      version: 'runtime-manifest/v9',
      digestsVerified: true,
    });
    expect(
      verifyCompatibleRuntimeManifestInventory({ status: 'deferred' }),
    ).toMatchObject({
      status: 'unknown-outcome',
      outcome: 'deferred',
    });
  });
});
