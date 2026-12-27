import path from 'node:path';
import type { z } from 'zod';
import {
  deploymentReservationFile,
  writeDeploymentReservationRegistryUnderLock,
} from '../deployment/reservation-registry.ts';
import { deploymentRootRegistryFile } from '../deployment/root-registry-file.ts';
import { writeDeploymentRootRegistryUnderLock } from '../deployment/roots.ts';
import { withObservationJournalLock } from '../node/observation/observation-journal.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  activeRuntimeManifestSetPath,
  withRuntimeManifestRegistryLock,
  writeActiveRuntimeManifestSetUnderLock,
} from '../runtime/manifest-registry.ts';
import { withHostAppsCatalogLock, writeHostAppsCatalogUnderLock } from './catalog.ts';
import {
  HostAppsIdentityCutoverExecuteRequestSchema,
  type HostAppsIdentityCutoverExecuteResult,
  HostAppsIdentityCutoverExecuteResultSchema,
  type HostAppsIdentityCutoverPreview,
  type HostAppsIdentityCutoverReceipt,
  HostAppsIdentityCutoverReceiptSchema,
  HostAppsIdentityCutoverRequestSchema,
} from './identity-cutover-contract.ts';
import { buildIdentityCutoverPlan } from './identity-cutover-plan.ts';
import {
  captureIdentityCutoverFile,
  type HostAppsIdentityCutoverStateName,
  readOptionalFile,
  restoreIdentityCutoverFile,
  writeIdentityCutoverFile,
} from './identity-cutover-storage.ts';

export async function previewHostAppsIdentityCutover(input: {
  stateRoot: string;
  catalogFile: string;
  request: z.input<typeof HostAppsIdentityCutoverRequestSchema>;
  now?: () => Date;
}): Promise<HostAppsIdentityCutoverPreview> {
  const built = await buildIdentityCutoverPlan({
    stateRoot: path.resolve(input.stateRoot),
    catalogFile: path.resolve(input.catalogFile),
    request: HostAppsIdentityCutoverRequestSchema.parse(input.request),
    now: input.now ?? (() => new Date()),
  });
  return 'preview' in built ? built.preview : built;
}

function receiptFile(stateRoot: string, requestId: string): string {
  return path.join(stateRoot, 'identity-cutovers', 'receipts', `${requestId}.json`);
}

async function readReceipt(
  target: string,
): Promise<HostAppsIdentityCutoverReceipt | null> {
  const raw = await readOptionalFile(target);
  if (raw === null) return null;
  return HostAppsIdentityCutoverReceiptSchema.parse(JSON.parse(raw));
}

export async function executeHostAppsIdentityCutover(input: {
  stateRoot: string;
  catalogFile: string;
  request: z.input<typeof HostAppsIdentityCutoverExecuteRequestSchema>;
  now?: () => Date;
  afterWrite?: (name: HostAppsIdentityCutoverStateName, index: number) => Promise<void>;
}): Promise<HostAppsIdentityCutoverExecuteResult> {
  const stateRoot = path.resolve(input.stateRoot);
  const catalogFile = path.resolve(input.catalogFile);
  const request = HostAppsIdentityCutoverExecuteRequestSchema.parse(input.request);
  const {
    requestId: _requestId,
    expectedPreviewDigest: _previewDigest,
    ...cutoverRequest
  } = request;
  const now = input.now ?? (() => new Date());
  return withNodeStateLock({ stateRoot, name: 'identity-cutover' }, async () => {
    const receiptTarget = receiptFile(stateRoot, request.requestId);
    const previous = await readReceipt(receiptTarget);
    if (previous) {
      return HostAppsIdentityCutoverExecuteResultSchema.parse(
        previous.previewDigest === request.expectedPreviewDigest
          ? {
              schema: 'host-apps-identity-cutover-execute/v1',
              status: 'replayed',
              receipt: previous,
            }
          : {
              schema: 'host-apps-identity-cutover-execute/v1',
              status: 'idempotency-conflict',
            },
      );
    }
    return withRuntimeManifestRegistryLock(request.targetRuntimeRoot, () =>
      withHostAppsCatalogLock(catalogFile, () =>
        withNodeStateLock({ stateRoot, name: 'deployment-roots' }, () =>
          withNodeStateLock({ stateRoot, name: 'deployment-reservations' }, () =>
            withObservationJournalLock(request.targetRuntimeRoot, async () => {
              const built = await buildIdentityCutoverPlan({
                stateRoot,
                catalogFile,
                request: cutoverRequest,
                now,
              });
              if (!('preview' in built)) {
                return HostAppsIdentityCutoverExecuteResultSchema.parse({
                  schema: 'host-apps-identity-cutover-execute/v1',
                  ...(built.reason === 'stale-catalog-revision'
                    ? { status: 'stale-preview' }
                    : { status: 'refused', reason: built.reason }),
                });
              }
              if (built.preview.digest !== request.expectedPreviewDigest) {
                return HostAppsIdentityCutoverExecuteResultSchema.parse({
                  schema: 'host-apps-identity-cutover-execute/v1',
                  status: 'stale-preview',
                });
              }
              const receipt = HostAppsIdentityCutoverReceiptSchema.parse({
                schema: 'host-apps-identity-cutover-receipt/v1',
                requestId: request.requestId,
                previewDigest: built.preview.digest,
                committedAt: now().toISOString(),
                sourceIdentity: request.sourceIdentity,
                targetIdentity: built.preview.target.identity,
                targetRepositoryId: built.preview.target.repositoryId,
                targetRuntimeRoot: built.preview.target.runtimeRoot,
                targetReleaseSha: built.preview.target.releaseSha,
                catalogRevision: built.catalog.revision,
                rootRevision: built.roots.revision,
                reservationRevision: built.reservations.revision,
                observationHistory: built.observationHistory,
              });
              const activeFile = activeRuntimeManifestSetPath(request.targetRuntimeRoot);
              const snapshots = await Promise.all([
                captureIdentityCutoverFile(activeFile, 0o640),
                captureIdentityCutoverFile(catalogFile, 0o640),
                captureIdentityCutoverFile(deploymentRootRegistryFile(stateRoot), 0o644),
                captureIdentityCutoverFile(deploymentReservationFile(stateRoot), 0o644),
                captureIdentityCutoverFile(receiptTarget, 0o640),
              ]);
              const note = async (
                name: HostAppsIdentityCutoverStateName,
                index: number,
              ) => {
                await input.afterWrite?.(name, index);
              };
              try {
                await writeActiveRuntimeManifestSetUnderLock(
                  request.targetRuntimeRoot,
                  built.activeManifests,
                );
                await note('active-manifest', 1);
                await writeHostAppsCatalogUnderLock(catalogFile, built.catalog);
                await note('catalog', 2);
                await writeDeploymentRootRegistryUnderLock(stateRoot, built.roots);
                await note('roots', 3);
                await writeDeploymentReservationRegistryUnderLock(
                  stateRoot,
                  built.reservations,
                );
                await note('reservations', 4);
                await writeIdentityCutoverFile(
                  receiptTarget,
                  `${JSON.stringify(receipt, null, 2)}\n`,
                  0o640,
                );
                await note('receipt', 5);
              } catch {
                try {
                  for (const snapshot of [...snapshots].reverse()) {
                    await restoreIdentityCutoverFile(snapshot);
                  }
                } catch {
                  throw new Error('identity-cutover-rollback-failed');
                }
                return HostAppsIdentityCutoverExecuteResultSchema.parse({
                  schema: 'host-apps-identity-cutover-execute/v1',
                  status: 'failed',
                  reason: 'rolled-back',
                });
              }
              return HostAppsIdentityCutoverExecuteResultSchema.parse({
                schema: 'host-apps-identity-cutover-execute/v1',
                status: 'committed',
                receipt,
              });
            }),
          ),
        ),
      ),
    );
  });
}
