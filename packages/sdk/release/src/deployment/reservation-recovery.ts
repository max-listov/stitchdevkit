import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { resolveCurrentVerificationOptions } from '../engine/current-verification.ts';
import { createReleaseLayout, deployLockFile } from '../engine/layout.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { DeploymentReservationRegistrySchema } from './reservation-contract.ts';
import { buildReservationCorrection } from './reservation-correction.ts';
import {
  type DeploymentReservationRecoveryReceipt,
  type DeploymentReservationRecoveryRequest,
  DeploymentReservationRecoveryRequestSchema,
} from './reservation-recovery-contract.ts';
import {
  commitReservationRecoveryJournal,
  digestReservationBytes,
  prepareReservationRecoveryJournal,
  readReservationRecoveryJournal,
} from './reservation-recovery-journal.ts';
import {
  assertRecoveryReceiptAbsent,
  deploymentReservationRecoveryReceiptFile,
  materializeReceipt,
} from './reservation-recovery-receipt.ts';
import { readReservationRecoverySource } from './reservation-recovery-source.ts';
import {
  deploymentReservationFile,
  serializeDeploymentReservationRegistry,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';

/** Correct a disproven allocation, never retire a deployment or move its runtime. */
export async function recoverDeploymentReservations(input: {
  project: ReleaseProject;
  request: DeploymentReservationRecoveryRequest;
  nodeContext: ReleaseNodeContext;
}): Promise<DeploymentReservationRecoveryReceipt> {
  const request = DeploymentReservationRecoveryRequestSchema.parse(input.request);
  const options = await resolveCurrentVerificationOptions(
    input.project,
    request.sha,
    'supervisor',
    undefined,
    input.nodeContext,
  );
  const stateRoot = options.nodeStateRoot;
  if (!stateRoot) throw new Error('reservation-recovery-node-state-required');
  const layout = createReleaseLayout(options);
  return withKernelFileLock(deployLockFile(layout.runtimeRoot), () =>
    withNodeStateLock({ stateRoot, name: 'deployment-roots' }, () =>
      withNodeStateLock({ stateRoot, name: 'deployment-reservations' }, async () => {
        const file = deploymentReservationFile(stateRoot);
        const bytes = await readFile(file, 'utf8');
        const registry = DeploymentReservationRegistrySchema.parse(JSON.parse(bytes));
        const source = await readReservationRecoverySource(options);
        const recorded = await readReservationRecoveryJournal(
          stateRoot,
          request.requestId,
        );
        const previous = recorded?.journal.receipt;
        if (recorded && previous) {
          const applied =
            recorded.phase === 'committed' ||
            digestReservationBytes(bytes) === recorded.journal.registryDigest;
          if (
            canonicalJson(previous.request) !== canonicalJson(request) ||
            canonicalJson(previous.identity) !== canonicalJson(source.identity) ||
            previous.runtimeRoot !== source.runtimeRoot ||
            previous.declarationDigest !== source.declarationDigest
          )
            throw new Error('reservation-recovery-idempotency-conflict');
          if (
            applied &&
            previous.changes.some(
              (change) =>
                !registry.reservations.some(
                  (entry) =>
                    canonicalJson(entry.identity) === canonicalJson(source.identity) &&
                    entry.variable === change.variable &&
                    entry.port === change.to,
                ),
            )
          )
            throw new Error('reservation-recovery-corrected-placement-changed');
          if (applied) {
            if (recorded.phase === 'prepared')
              await commitReservationRecoveryJournal(stateRoot, recorded.journal, bytes);
            await materializeReceipt(stateRoot, previous);
            return previous;
          }
        }
        await assertRecoveryReceiptAbsent(stateRoot, request.requestId);
        const built = buildReservationCorrection({
          registry,
          source,
          request,
          digest: digestReservationBytes(bytes),
          ...(previous ? { committedAt: previous.committedAt } : {}),
        });
        const journal = await prepareReservationRecoveryJournal(
          stateRoot,
          built.receipt,
          serializeDeploymentReservationRegistry(built.corrected),
        );
        await mkdirExactMode(
          path.dirname(
            deploymentReservationRecoveryReceiptFile(stateRoot, request.requestId),
          ),
          { mode: 0o750, recursive: true },
        );
        // Independent rereads fence non-cooperative drift during proof construction.
        if (
          (await readFile(file, 'utf8')) !== bytes ||
          (await readReservationRecoverySource(options)).fence !== source.fence
        )
          throw new Error('reservation-recovery-source-changed');
        await writeDeploymentReservationRegistryUnderLock(stateRoot, built.corrected);
        await commitReservationRecoveryJournal(
          stateRoot,
          journal,
          await readFile(file, 'utf8'),
        );
        await materializeReceipt(stateRoot, built.receipt);
        return built.receipt;
      }),
    ),
  );
}
