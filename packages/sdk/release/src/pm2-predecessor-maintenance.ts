import { randomUUID } from 'node:crypto';
import { canonicalDigest, canonicalJson } from '../../src/index.ts';
import {
  type Pm2PredecessorMaintenanceRequest,
  Pm2PredecessorMaintenanceRequestSchema,
} from './adapters/pm2-predecessor-maintenance-contract.ts';
import {
  maintenanceCandidate,
  maintenancePredecessors,
  maintenanceScope,
} from './adapters/pm2-predecessor-maintenance-preflight.ts';
import { executePm2PredecessorMaintenance } from './adapters/pm2-predecessor-maintenance-run.ts';
import { readMaintenanceReceipt } from './adapters/pm2-predecessor-maintenance-state.ts';
import { createReleaseLayout, deployLockFile } from './engine/layout.ts';
import type { ReleaseOptions } from './engine/options-schema.ts';
import { withKernelFileLock } from './system/kernel-file-lock.ts';

export {
  type Pm2PredecessorMaintenanceReceipt,
  Pm2PredecessorMaintenanceReceiptSchema,
  type Pm2PredecessorMaintenanceRequest,
  Pm2PredecessorMaintenanceRequestSchema,
} from './adapters/pm2-predecessor-maintenance-contract.ts';

/** Capture is read-only: prepare and rehearse the exact candidate before asking to interrupt its predecessors. */
export async function capturePm2PredecessorMaintenance(input: {
  options: ReleaseOptions;
  processes: readonly string[];
  acceptsDisruptiveInterruption: true;
  reason: string;
}): Promise<Pm2PredecessorMaintenanceRequest> {
  return withKernelFileLock(
    deployLockFile(createReleaseLayout(input.options).runtimeRoot),
    async () => {
      const candidate = await maintenanceCandidate(input.options);
      const scope = await maintenanceScope();
      const captured = await maintenancePredecessors(
        input.options,
        scope,
        input.processes,
      );
      return Pm2PredecessorMaintenanceRequestSchema.parse({
        schema: 'pm2-predecessor-maintenance/v2',
        id: randomUUID(),
        candidateSha: candidate.targetSha,
        candidateDigest: candidate.candidateDigest,
        runnerSha256: candidate.runnerSha256,
        scope,
        acceptsDisruptiveInterruption: input.acceptsDisruptiveInterruption,
        reason: input.reason,
        capturedAt: new Date().toISOString(),
        processes: captured.rows,
      });
    },
  );
}

/** Restart retained code with a sufficient timeout, then leave ordinary deployment admission in charge. */
export async function runPm2PredecessorMaintenance(input: {
  options: ReleaseOptions;
  request: Pm2PredecessorMaintenanceRequest;
}) {
  const request = Pm2PredecessorMaintenanceRequestSchema.parse(input.request);
  const { options } = input;
  if (
    options.sha !== request.candidateSha ||
    options.candidateDigest !== request.candidateDigest ||
    options.runnerSha256 !== request.runnerSha256
  )
    throw new Error('pm2-maintenance-candidate-identity-mismatch');
  return withKernelFileLock(
    deployLockFile(createReleaseLayout(options).runtimeRoot),
    () => executePm2PredecessorMaintenance(options, request),
  );
}

/** Inspect durable recovery boundaries. Issued-but-unconfirmed operations are never replayed by guessing. */
export async function inspectPm2PredecessorMaintenance(input: {
  options: ReleaseOptions;
  request: Pm2PredecessorMaintenanceRequest;
}) {
  const request = Pm2PredecessorMaintenanceRequestSchema.parse(input.request);
  const receipt = await readMaintenanceReceipt(input.options, request);
  if (!receipt)
    return {
      status: 'not-started',
      requestDigest: canonicalDigest(request),
      receipt: null,
    };
  if (canonicalJson(receipt.request) !== canonicalJson(request))
    throw new Error('pm2-maintenance-recovery-identity-mismatch');
  return {
    status:
      receipt.status === 'completed'
        ? 'completed'
        : receipt.status === 'manual-required' ||
            receipt.processes.some((row) => row.status === 'issued')
          ? 'manual-required'
          : 'resumable',
    requestDigest: receipt.requestDigest,
    receipt,
  };
}
