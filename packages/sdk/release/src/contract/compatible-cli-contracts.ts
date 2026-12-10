import type { z } from 'zod';
import {
  ContractDeploymentIdentityContract,
  contractGitSha,
  contractInt,
  contractNonEmptyString,
  contractNonNegInt,
  contractNumber,
  contractSha256Hex,
  contractString,
  contractUnknownRecord,
  contractUtcInstant,
} from './node-contract-primitives.ts';
import {
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  contractOptional,
  contractRecord,
  contractUnion,
  openEnum,
  type ReaderOf,
} from './node-contract-shape.ts';

/*
 * Tolerant reader schemas for CLI action JSON outputs that external observers parse without
 * bundling server-side filesystem code. Every object uses `contractObject(...).reader` (ignoring
 * future fields) and every extensible reason/outcome uses `openEnum(...)`.
 *
 * Pure browser-safe module: imports `zod` only (transitively via `node-contract-shape.ts`).
 */

const CompatibleInstalledReleaseContract = contractObject({
  version: contractNonEmptyString(128),
  sha: contractGitSha(),
  artifactDigest: contractSha256Hex(),
  contentDigest: contractSha256Hex(),
  invocationId: contractNonEmptyString(128),
  catalogRevision: contractNonNegInt(),
});

const CompatibleDeploymentInstallPlanContract = contractObject({
  schema: contractLiteral('deployment-install-plan/v1'),
  deployment: ContractDeploymentIdentityContract,
  target: contractObject({
    nodeId: contractNonEmptyString(128),
    runtimeRoot: contractNonEmptyString(1_024),
    bindingDigest: contractSha256Hex(),
  }),
  release: contractObject({
    requestedVersion: contractNullable(contractNonEmptyString(128)),
    version: contractNonEmptyString(128),
    tag: contractNonEmptyString(256),
    sha: contractGitSha(),
    publicationDigest: contractSha256Hex(),
  }),
  artifact: contractUnknownRecord(),
  actions: contractUnknownRecord(),
  digest: contractSha256Hex(),
});

export const CompatibleDeploymentInstallResultContract = contractUnion([
  contractObject({
    schema: contractLiteral('deployment-install-result/v1'),
    status: contractLiteral('planned'),
    plan: CompatibleDeploymentInstallPlanContract,
    installed: contractNullable(CompatibleInstalledReleaseContract),
  }),
  contractObject({
    schema: contractLiteral('deployment-install-result/v1'),
    status: openEnum(['installed', 'already-installed']),
    plan: CompatibleDeploymentInstallPlanContract,
    installed: CompatibleInstalledReleaseContract,
  }),
  contractObject({
    schema: contractLiteral('deployment-install-result/v1'),
    status: contractLiteral('refused'),
    code: openEnum([
      'invalid-request',
      'plan-unavailable',
      'plan-changed',
      'installation-failed',
    ]),
    confirmedDigest: contractNullable(contractSha256Hex()),
    currentDigest: contractNullable(contractSha256Hex()),
  }),
]);
export const CompatibleDeploymentInstallResultSchema =
  CompatibleDeploymentInstallResultContract.reader;
export type CompatibleDeploymentInstallResult = ReaderOf<
  typeof CompatibleDeploymentInstallResultContract
>;

const LocalCheckIdentityContract = contractObject({
  dev: contractNumber(),
  ino: contractNumber(),
});

const LocalCheckEntryRefusalContract = openEnum([
  'symlink',
  'not-a-directory',
  'unrecognized-name',
  'unreadable',
  'occupied',
  'live',
  'liveness-unmeasurable',
]);

export const CompatibleLocalCheckCachePlanContract = contractObject({
  schema: contractLiteral('local-check-cache-plan/v1'),
  root: contractNonEmptyString(1_024),
  rootIdentity: contractNullable(LocalCheckIdentityContract),
  plannedAt: contractUtcInstant(),
  maxAgeMs: contractNonNegInt(),
  planId: contractSha256Hex(),
  entries: contractArray(
    contractObject({
      name: contractNonEmptyString(256),
      kind: openEnum(['project', 'interrupted-removal']),
      identity: LocalCheckIdentityContract,
      lastUsedAt: contractNullable(contractUtcInstant()),
      bytes: contractNonNegInt(),
      verdict: openEnum(['expired', 'fresh', 'refused']),
      reason: contractNullable(LocalCheckEntryRefusalContract),
    }),
  ),
});
export const CompatibleLocalCheckCachePlanSchema =
  CompatibleLocalCheckCachePlanContract.reader;
export type CompatibleLocalCheckCachePlan = ReaderOf<
  typeof CompatibleLocalCheckCachePlanContract
>;

const LocalCheckApplyRefusalContract = openEnum([
  'symlink',
  'not-a-directory',
  'unrecognized-name',
  'unreadable',
  'occupied',
  'live',
  'liveness-unmeasurable',
  'identity-changed',
  'changed-after-plan',
]);

export const CompatibleLocalCheckCacheReceiptContract = contractObject({
  schema: contractLiteral('local-check-cache-receipt/v1'),
  planId: contractString(),
  root: contractString(),
  appliedAt: contractUtcInstant(),
  entries: contractArray(
    contractObject({
      name: contractString(),
      outcome: openEnum(['removed', 'kept', 'refused', 'gone']),
      reason: contractNullable(LocalCheckApplyRefusalContract),
      bytes: contractNonNegInt(),
    }),
  ),
  removedBytes: contractNonNegInt(),
});
export const CompatibleLocalCheckCacheReceiptSchema =
  CompatibleLocalCheckCacheReceiptContract.reader;
export type CompatibleLocalCheckCacheReceipt = ReaderOf<
  typeof CompatibleLocalCheckCacheReceiptContract
>;

const CompatibleNodeMemoryPauseEntryContract = contractObject({
  pid: contractInt({ min: 1 }),
  stands: contractArray(contractNonEmptyString(256)),
  pausedAt: contractUtcInstant(),
  returnedAt: contractNullable(contractUtcInstant()),
  state: openEnum(['active', 'returned', 'orphaned', 'unknown']),
  admissionId: contractNullable(contractNonEmptyString(64)),
  label: contractNullable(contractNonEmptyString(256)),
  project: contractNullable(contractNonEmptyString(128)),
  kind: contractNullable(openEnum(['test', 'build', 'gate', 'release', 'other'])),
  reasons: contractRecord(contractString()),
  expectedDurationMs: contractNullable(contractInt({ min: 1 })),
  expectedReturnAt: contractNullable(contractUtcInstant()),
});

const CompatibleNodeMemoryPauseHistoryEntryContract = contractObject({
  stand: contractOptional(contractNonEmptyString(256)),
  stands: contractOptional(contractArray(contractNonEmptyString(256))),
  pausedAt: contractOptional(contractUtcInstant()),
  returnedAt: contractOptional(contractNullable(contractUtcInstant())),
  recordedAt: contractOptional(contractUtcInstant()),
  outcome: contractOptional(openEnum(['returned', 'failed', 'orphaned', 'unknown'])),
  reason: contractOptional(contractNullable(contractString())),
});

export const CompatibleNodeMemoryPauseSnapshotContract = contractUnion([
  contractObject({
    status: contractLiteral('ok'),
    observedAt: contractUtcInstant(),
    pauses: contractArray(CompatibleNodeMemoryPauseEntryContract),
    history: contractArray(CompatibleNodeMemoryPauseHistoryEntryContract),
    configuredStands: contractArray(
      contractObject({
        name: contractNonEmptyString(256),
        reason: contractString(),
      }),
    ),
  }),
  contractObject({
    status: contractLiteral('unmanaged'),
    observedAt: contractUtcInstant(),
  }),
  contractObject({
    status: contractLiteral('unavailable'),
    observedAt: contractUtcInstant(),
    reason: openEnum(['policy-unreadable', 'records-unreadable', 'record-invalid']),
    detail: contractNonEmptyString(1_024),
  }),
]);
export const CompatibleNodeMemoryPauseSnapshotSchema =
  CompatibleNodeMemoryPauseSnapshotContract.reader;
export type CompatibleNodeMemoryPauseSnapshot = z.infer<
  typeof CompatibleNodeMemoryPauseSnapshotSchema
>;
