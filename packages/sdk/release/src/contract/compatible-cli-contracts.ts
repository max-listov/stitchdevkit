import type { z } from 'zod';
import {
  ContractDeploymentIdentityContract,
  contractGitSha,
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
  contractUnion,
  openEnum,
  type ReaderOf,
} from './node-contract-shape.ts';
import { NodeMemoryPauseSnapshotContract } from './node-memory-pause-contract.ts';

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

const CompatibleDeploymentInstallResultContract = contractUnion([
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

const CompatibleLocalCheckCachePlanContract = contractObject({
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

const CompatibleLocalCheckCacheReceiptContract = contractObject({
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

const DevStandNextCacheKindContract = openEnum([
  'next-dev',
  'next-diagnostics',
  'next-build',
  'interrupted-removal',
]);

const DevStandNextCacheEntryRefusalContract = openEnum([
  'symlink',
  'not-a-directory',
  'cross-filesystem',
  'unreadable',
  'stand-running',
  'stand-awake',
  'needed-to-start',
  'stand-status-unknown',
  'memory-paused',
  'active-run',
  'activity-unavailable',
  'live',
  'liveness-unmeasurable',
  'occupied',
  'pinned',
]);

const CompatibleDevStandNextCachePlanContract = contractObject({
  schema: contractLiteral('dev-stand-next-cache-plan/v1'),
  plannedAt: contractUtcInstant(),
  maxAgeMs: contractNonNegInt(),
  planId: contractSha256Hex(),
  entries: contractArray(
    contractObject({
      standId: contractNonEmptyString(128),
      projectId: contractNonEmptyString(128),
      projectRoot: contractNonEmptyString(1_024),
      relativePath: contractNonEmptyString(1_024),
      kind: DevStandNextCacheKindContract,
      identity: LocalCheckIdentityContract,
      lastUsedAt: contractNullable(contractUtcInstant()),
      bytes: contractNonNegInt(),
      verdict: openEnum(['expired', 'fresh', 'refused']),
      reason: contractNullable(DevStandNextCacheEntryRefusalContract),
    }),
  ),
});
export const CompatibleDevStandNextCachePlanSchema =
  CompatibleDevStandNextCachePlanContract.reader;
export type CompatibleDevStandNextCachePlan = ReaderOf<
  typeof CompatibleDevStandNextCachePlanContract
>;

const DevStandNextCacheApplyRefusalContract = openEnum([
  'symlink',
  'not-a-directory',
  'cross-filesystem',
  'unreadable',
  'stand-running',
  'stand-awake',
  'needed-to-start',
  'stand-status-unknown',
  'memory-paused',
  'active-run',
  'activity-unavailable',
  'live',
  'liveness-unmeasurable',
  'occupied',
  'pinned',
  'stand-changed',
  'identity-changed',
  'changed-after-plan',
]);

const CompatibleDevStandNextCacheReceiptContract = contractObject({
  schema: contractLiteral('dev-stand-next-cache-receipt/v1'),
  planId: contractString(),
  appliedAt: contractUtcInstant(),
  entries: contractArray(
    contractObject({
      standId: contractNonEmptyString(128),
      projectId: contractNonEmptyString(128),
      relativePath: contractNonEmptyString(1_024),
      kind: DevStandNextCacheKindContract,
      outcome: openEnum(['removed', 'kept', 'refused', 'gone']),
      reason: contractNullable(DevStandNextCacheApplyRefusalContract),
      bytes: contractNonNegInt(),
    }),
  ),
  removedBytes: contractNonNegInt(),
});
export const CompatibleDevStandNextCacheReceiptSchema =
  CompatibleDevStandNextCacheReceiptContract.reader;
export type CompatibleDevStandNextCacheReceipt = ReaderOf<
  typeof CompatibleDevStandNextCacheReceiptContract
>;

/** The reader of `node-stand-pauses-read --json`, from the one declaration its writer uses. */
export const CompatibleNodeMemoryPauseSnapshotSchema =
  NodeMemoryPauseSnapshotContract.reader;
export type CompatibleNodeMemoryPauseSnapshot = z.infer<
  typeof CompatibleNodeMemoryPauseSnapshotSchema
>;
