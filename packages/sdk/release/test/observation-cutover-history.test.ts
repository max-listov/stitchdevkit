import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsIdentityCutoverReceiptSchema } from '../src/host-apps/identity-cutover-contract.ts';
import {
  historicalEventLineage,
  observationLineages,
} from '../src/node/observation/cutover/observation-cutover-history.ts';
import { digest } from '../src/node/observation/release-identity.ts';

function identity(projectId: string) {
  return {
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  };
}
function receipt(source: string, target: string, revision: number) {
  return HostAppsIdentityCutoverReceiptSchema.parse({
    schema: 'host-apps-identity-cutover-receipt/v1',
    requestId: randomUUID(),
    previewDigest: 'a'.repeat(64),
    committedAt: '2026-09-20T12:00:00.000Z',
    sourceIdentity: identity(source),
    targetIdentity: identity(target),
    targetRepositoryId: `example/${target}`,
    targetRuntimeRoot: `/srv/${target}`,
    targetReleaseSha: 'a'.repeat(40),
    catalogRevision: revision,
    rootRevision: revision,
    reservationRevision: revision,
    observationHistory: {
      sourceRuntimeRoot: `/srv/${source}`,
      throughCursor: `v1-${String(revision).padStart(20, '0')}`,
    },
  });
}
function catalog(project: string, revision: number) {
  return HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision,
    deployments: [
      {
        identity: identity(project),
        repositoryId: `example/${project}`,
        runtimeRoot: `/srv/${project}`,
        targets: [],
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: '2026-09-20T12:00:00.000Z',
      },
    ],
  });
}

test('lineage follows committed revisions through repeated identity names without trusting future records', () => {
  const first = receipt('alpha', 'beta', 2);
  const second = receipt('beta', 'alpha', 3);
  const third = receipt('alpha', 'beta', 4);
  const lineages = observationLineages(catalog('beta', 4), [first, second, third]);
  expect(lineages.map((lineage) => lineage.receipt.requestId)).toEqual([
    third.requestId,
    second.requestId,
    first.requestId,
  ]);
  expect(
    historicalEventLineage({
      lineages,
      runtimeRoot: '/srv/beta',
      identity: first.sourceIdentity,
      ownerCursor: 'v1-00000000000000000004',
    })?.receipt.requestId,
  ).toBe(third.requestId);
  expect(
    historicalEventLineage({
      lineages,
      runtimeRoot: '/srv/beta',
      identity: first.sourceIdentity,
      ownerCursor: 'v1-00000000000000000005',
    }),
  ).toBeUndefined();
  expect(
    historicalEventLineage({
      lineages,
      runtimeRoot: '/srv/unrelated',
      identity: first.sourceIdentity,
      ownerCursor: 'v1-00000000000000000001',
    }),
  ).toBeUndefined();
});

test('a foreign, ambiguous or uncommitted receipt cannot authorize a catalog journal', () => {
  const proof = receipt('alpha', 'beta', 2);
  expect(observationLineages(catalog('beta', 1), [proof])).toEqual([]);
  expect(
    observationLineages(catalog('beta', 2), [
      { ...proof, targetRepositoryId: 'example/foreign' },
    ]),
  ).toEqual([]);
  expect(
    observationLineages(catalog('beta', 2), [
      { ...proof, targetRuntimeRoot: '/srv/foreign' },
    ]),
  ).toEqual([]);
  expect(
    observationLineages(catalog('beta', 2), [
      proof,
      { ...proof, requestId: randomUUID() },
    ]),
  ).toEqual([]);
  const { observationHistory, ...legacy } = proof;
  if (!observationHistory) throw new Error('Expected history');
  expect(observationLineages(catalog('beta', 2), [legacy])).toEqual([]);
  expect(
    observationLineages(catalog('beta', 2), [legacy], {
      [proof.requestId]: { ...observationHistory, receiptDigest: digest(proof) },
    }),
  ).toEqual([]);
  expect(
    observationLineages(catalog('beta', 2), [legacy], {
      [proof.requestId]: { ...observationHistory, receiptDigest: digest(legacy) },
    }),
  ).toHaveLength(1);
});
