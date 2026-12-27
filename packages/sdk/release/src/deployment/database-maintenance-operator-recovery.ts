import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { runHostRequirements } from '../engine/candidate.ts';
import { resolveCurrentVerificationOptions } from '../engine/current-verification.ts';
import { captureRecoveryServingProcesses } from '../engine/database-maintenance-recovery-processes.ts';
import {
  maintenanceRecoveryPaths,
  readMaintenanceRecoveryDocument,
  readMaintenanceRecoverySource,
} from '../engine/database-maintenance-recovery-source.ts';
import {
  preserveMaintenanceRecoveryMetadata,
  readRecoveredMaintenanceEvidence,
  writeMaintenanceRecoveryReceipt,
} from '../engine/database-maintenance-recovery-store.ts';
import {
  assertInspection,
  contextFor,
  normalizedInspection,
  operation,
  updateEvidence,
} from '../engine/database-maintenance-state.ts';
import type { MaintenanceVerificationLifecycle } from '../engine/database-maintenance-verification.ts';
import {
  createReleaseLayout,
  deployLockFile,
  getActiveReleaseSha,
} from '../engine/layout.ts';
import { readReleasePrivateEnvironment } from '../engine/release-binding.ts';
import { verifyRelease } from '../engine/stages/verify.ts';
import type { ReleaseNodeContext } from '../runner/runner-node-context.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { assertCandidateTree } from './database-maintenance-recovery.ts';
import {
  DatabaseMaintenanceOperatorValidationSchema,
  DatabaseMaintenanceRecoveryPointerSchema,
  DatabaseMaintenanceRecoveryPreviewResultSchema,
  DatabaseMaintenanceRecoveryReceiptSchema,
} from './database-maintenance-recovery-contract.ts';

/** Record an already completed, explicitly authorized operator restoration. No runtime or SQL mutation. */
export async function acknowledgeDatabaseMaintenanceOperatorRecovery(input: {
  project: ReleaseProject;
  sha: string;
  servingSha: string;
  attemptId: string;
  operatorReceipt: string;
  operatorReceiptDigest: string;
  dryRun: boolean;
  nodeContext?: ReleaseNodeContext;
}) {
  const sha = GitShaSchema.parse(input.sha);
  const servingSha = GitShaSchema.parse(input.servingSha);
  const receiptDigest = Sha256HexSchema.parse(input.operatorReceiptDigest);
  const relativePath = input.operatorReceipt;
  if (
    sha === servingSha ||
    !relativePath.startsWith('private/') ||
    path.posix.normalize(relativePath) !== relativePath ||
    relativePath.split('/').includes('..')
  )
    throw new Error(
      'Operator recovery requires a distinct predecessor and a canonical private receipt path',
    );
  const serving = await resolveCurrentVerificationOptions(
    input.project,
    servingSha,
    'supervisor',
    undefined,
    input.nodeContext,
  );
  const options = { ...serving, sha };
  const layout = createReleaseLayout(options);
  return withKernelFileLock(deployLockFile(layout.runtimeRoot), async () => {
    const startedAt = new Date().toISOString();
    const original = await readMaintenanceRecoverySource(
      options,
      input.attemptId,
      servingSha,
      false,
      'command-refusal',
    );
    const capability = input.project.database?.maintenance;
    const backup = original.maintenance.backup;
    if (!capability?.verifyOperatorRecovery || !backup || !original.servingMetadata)
      throw new Error(
        'Operator recovery acknowledgement requires maintenance.verifyOperatorRecovery',
      );
    const privateEnvironment = await readReleasePrivateEnvironment(options);
    const context = contextFor(
      options,
      original.maintenance.pendingMigrations,
      privateEnvironment,
    );
    const assertSource = async () => {
      if (
        (await getActiveReleaseSha(layout)) !== servingSha ||
        canonicalJson(
          (
            await readMaintenanceRecoverySource(
              options,
              input.attemptId,
              servingSha,
              false,
              'command-refusal',
            )
          ).source,
        ) !== canonicalJson(original.source)
      )
        throw new Error('Operator recovery source or serving predecessor changed');
      await assertCandidateTree(options, original.rehearsal, undefined, servingSha);
      assertInspection(
        context,
        normalizedInspection(await capability.inspect(context)),
        'inactive',
        'running',
      );
    };
    const validate = async () => {
      await assertSource();
      const receipt = await readMaintenanceRecoveryDocument(
        layout.stateRoot,
        relativePath,
      );
      if (receipt.digest !== receiptDigest)
        throw new Error('Operator recovery receipt digest differs');
      const proof = DatabaseMaintenanceOperatorValidationSchema.parse(
        await capability.verifyOperatorRecovery?.(context, {
          source: original.source,
          backup,
          operatorReceipt: { relativePath, digest: receipt.digest, value: receipt.value },
        }),
      );
      if (
        proof.sourceDigest !== canonicalDigest(original.source) ||
        canonicalJson(proof.backup) !== canonicalJson(original.maintenance.backup) ||
        proof.operatorReceipt.relativePath !== relativePath ||
        proof.operatorReceipt.digest !== receiptDigest ||
        Date.parse(proof.restoredAt) <
          Date.parse(original.maintenance.mutationStartedAt ?? '') ||
        Date.parse(proof.restoredAt) > Date.now()
      )
        throw new Error(
          'Operator recovery approval does not identify this original failure and restoration',
        );
      await assertSource();
      if (
        (await readMaintenanceRecoveryDocument(layout.stateRoot, relativePath)).digest !==
        receiptDigest
      )
        throw new Error('Operator recovery receipt changed during verification');
      return proof;
    };
    await runHostRequirements(options, privateEnvironment);
    const proof = await validate();
    if (canonicalJson(await validate()) !== canonicalJson(proof))
      throw new Error('Operator recovery approval changed during verification');
    const processes = await captureRecoveryServingProcesses(
      serving,
      original.servingMetadata,
    );
    let existing = null;
    if (await readRecoveredMaintenanceEvidence(options)) {
      const paths = maintenanceRecoveryPaths(options);
      const pointer = await readMaintenanceRecoveryDocument(paths.root, `${sha}.json`);
      const parsedPointer = DatabaseMaintenanceRecoveryPointerSchema.parse(pointer.value);
      const stored = DatabaseMaintenanceRecoveryReceiptSchema.parse(
        (
          await readMaintenanceRecoveryDocument(
            paths.receipts,
            `${parsedPointer.recoveryId}.json`,
          )
        ).value,
      );
      if (
        !stored.database ||
        !('operatorReceipt' in stored.database) ||
        canonicalJson(stored.database) !== canonicalJson(proof)
      )
        throw new Error('Maintenance generation already has another verified recovery');
      existing = stored;
    }
    const assertStable = async () => {
      await assertSource();
      await processes.assertUnchanged();
      if (
        (await readMaintenanceRecoveryDocument(layout.stateRoot, relativePath)).digest !==
        receiptDigest
      )
        throw new Error('Operator recovery receipt changed during verification');
    };
    let restored = updateEvidence(original.maintenance, {
      verification: {
        sha: servingSha,
        protectedAt: new Date().toISOString(),
        public: { status: 'pending', checkedAt: null, failure: null },
      },
    });
    const lifecycle: MaintenanceVerificationLifecycle = {
      async protectedVerified() {
        await assertStable();
      },
      async beforePublic() {
        await assertStable();
      },
      async publicVerified(result) {
        if (result.status !== 'passed')
          throw new Error('Operator recovery public verification failed');
        if (!restored.verification)
          throw new Error('Operator recovery verification is missing');
        restored = updateEvidence(restored, {
          verification: {
            ...restored.verification,
            public: {
              status: 'passed',
              checkedAt: new Date().toISOString(),
              failure: null,
            },
          },
        });
      },
    };
    const verification = await verifyRelease(serving, privateEnvironment, {
      logWindow: 'verification',
      maintenanceVerification: lifecycle,
      recoveryProcessSnapshots: processes.snapshots,
      persistVerification: !input.dryRun && existing === null,
    });
    await assertStable();
    if (input.dryRun)
      return DatabaseMaintenanceRecoveryPreviewResultSchema.parse({
        databaseMaintenanceRecoveryPreview: {
          source: original.source,
          servingSha,
          pendingMigrations: context.pendingMigrations,
          databaseReady: true,
          operatorValidation: proof,
        },
      });
    if (existing !== null) return { databaseMaintenanceRecovery: existing };
    await preserveMaintenanceRecoveryMetadata(options, original);
    await assertStable();
    restored = updateEvidence(restored, {
      status: 'recovered',
      recovery: 'operator-restored',
      lastInspection: normalizedInspection(await capability.inspect(context)),
      interruptionFinishedAt: proof.restoredAt,
      interruptionMs: restored.interruptionStartedAt
        ? Math.max(
            0,
            Date.parse(proof.restoredAt) - Date.parse(restored.interruptionStartedAt),
          )
        : null,
      operations: operation(restored, 'acknowledge-operator-recovery'),
    });
    return {
      databaseMaintenanceRecovery: await writeMaintenanceRecoveryReceipt(options, {
        schema: 'database-maintenance-recovery/v1',
        recoveryId: randomUUID(),
        source: original.source,
        status: 'verified',
        startedAt,
        finishedAt: new Date().toISOString(),
        database: proof,
        maintenance: restored,
        verification,
        servingProcessSnapshots: processes.snapshots,
        servingProcessInstances: processes.instances,
        failure: null,
      }),
    };
  });
}
