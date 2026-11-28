import path from 'node:path';
import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  DatabaseMaintenancePreMutationRecoveryResultSchema,
  DatabaseMaintenanceRecoveryPreviewResultSchema,
  DatabaseMaintenanceRecoveryReceiptSchema,
  DatabaseMaintenanceRecoveryResultSchema,
} from '../deployment/database-maintenance-recovery-contract.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { parseDatabaseMaintenanceRecoveryArguments } from '../runner/runner-database-maintenance-recovery.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { runServingRunner } from './serving-runner.ts';

interface RecoveryRequest {
  config: ReleaseDeployConfig;
  sha: string;
  servingSha?: string;
  attemptId: string;
  /** The failed release directory is gone: a tree rebuilt on the node from its commit; requires `servingSha`. */
  retiredReleaseRoot?: string;
  /** Explicitly record an existing owner-authorized restoration; this never restores processes. */
  operatorRecovery?: { receipt: string; sha256: string };
  executables?: { ssh?: string; scp?: string };
}

/** The serving runner executes the command; the arguments are re-validated on both sides. */
async function runRecoveryCommand(input: RecoveryRequest, dryRun: boolean) {
  const args = parseDatabaseMaintenanceRecoveryArguments(
    [
      '--sha',
      input.sha,
      '--attempt',
      input.attemptId,
      ...(input.servingSha ? ['--serving-sha', input.servingSha] : []),
      ...(input.retiredReleaseRoot
        ? ['--release-retired', '--release-root', input.retiredReleaseRoot]
        : []),
      ...(dryRun ? ['--dry-run'] : []),
      ...(input.operatorRecovery
        ? [
            '--acknowledge-operator-recovery',
            '--operator-receipt',
            input.operatorRecovery.receipt,
            '--operator-receipt-sha256',
            input.operatorRecovery.sha256,
          ]
        : []),
    ],
    false,
  );
  const run = await runServingRunner({
    config: input.config,
    command: buildRemoteShellCommand([
      'recover-database-maintenance',
      '--sha',
      args.sha,
      '--attempt',
      args.attemptId,
      ...(args.servingSha ? ['--serving-sha', args.servingSha] : []),
      ...(args.retiredRelease
        ? ['--release-retired', '--release-root', args.releaseRoot ?? '']
        : []),
      ...(args.dryRun ? ['--dry-run'] : []),
      ...(args.operatorRecovery
        ? [
            '--acknowledge-operator-recovery',
            '--operator-receipt',
            args.operatorReceipt ?? '',
            '--operator-receipt-sha256',
            args.operatorReceiptDigest ?? '',
          ]
        : []),
    ]),
    lock: false,
    purpose: 'database maintenance recovery',
    timeoutMs: 30 * 60 * 1000,
    executables: input.executables,
  });
  if (run.exitCode !== 0)
    throw new Error(
      `Database maintenance recovery failed: ${run.stderr.trim().slice(-2000)}`,
    );
  return { args, run, ...readRecoveryAnswer({ args, run, dryRun }) };
}

/**
 * The runner's last line, judged against what was asked. A maintenance that failed before its
 * migration is closed on the node that serves the predecessor, so the served SHA is the one that
 * answer names, not the failed one; any other answer keeps the serving SHA it was asked for.
 */
export function readRecoveryAnswer(input: {
  args: { sha: string; attemptId: string; servingSha?: string };
  run: { sha: string; stdout: string };
  dryRun: boolean;
}) {
  const { args, run, dryRun } = input;
  const answer: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '');
  const preMutation =
    DatabaseMaintenancePreMutationRecoveryResultSchema.safeParse(answer);
  if (preMutation.success) {
    const result = preMutation.data.databaseMaintenancePreMutationRecovery;
    if (
      result.sha !== args.sha ||
      result.attemptId !== args.attemptId ||
      result.servingSha !== run.sha ||
      (args.servingSha !== undefined && result.servingSha !== args.servingSha) ||
      result.status !== (dryRun ? 'would-recover' : 'recovered')
    )
      throw new Error(
        'Database maintenance recovery returned foreign or unverified evidence',
      );
    return { answer, preMutation: preMutation.data };
  }
  if (run.sha !== (args.servingSha ?? args.sha))
    throw new Error('Database maintenance recovery serving SHA changed before execution');
  return { answer, preMutation: null };
}

/** Read-only admission on the serving node: no maintenance, no receipt. */
export async function previewServingDatabaseMaintenanceRecovery(input: RecoveryRequest) {
  const { answer, preMutation } = await runRecoveryCommand(input, true);
  const result =
    preMutation ?? DatabaseMaintenanceRecoveryPreviewResultSchema.parse(answer);
  if (
    Boolean(input.operatorRecovery) !==
    ('databaseMaintenanceRecoveryPreview' in result &&
      result.databaseMaintenanceRecoveryPreview.operatorValidation !== undefined)
  )
    throw new Error('Database maintenance recovery returned another proof mode');
  return result;
}

/** Ship the installed engine and declaration, then let its API hold the deploy lock. */
export async function recoverServingDatabaseMaintenance(input: RecoveryRequest) {
  const { args, run, preMutation } = await runRecoveryCommand(input, false);
  if (preMutation) return preMutation;
  const root = path.join(
    releaseRuntimeRoot(input.config.project),
    'state/runtime/database-maintenance-recovery',
  );
  const terminal = DatabaseMaintenanceRecoveryResultSchema.parse(
    JSON.parse(run.stdout.trim().split('\n').at(-1) ?? ''),
  ).databaseMaintenanceRecovery;
  const receipt = DatabaseMaintenanceRecoveryReceiptSchema.parse(
    JSON.parse(
      (
        await runStageCommand({
          command: input.executables?.ssh ?? 'ssh',
          args: [
            input.config.project.sshHost,
            buildRemoteShellCommand([
              'cat',
              path.join(root, 'receipts', `${terminal.recoveryId}.json`),
            ]),
          ],
          cwd: input.config.projectRoot,
          descendants: {
            leave:
              'an ssh ControlPersist master from the operator configuration serves the next connection',
          },
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout,
    ),
  );
  const { digest, ...body } = receipt;
  if (
    digest !== canonicalDigest(body) ||
    digest !== terminal.digest ||
    receipt.recoveryId !== terminal.recoveryId ||
    receipt.status !== 'verified' ||
    receipt.source.sha !== args.sha ||
    receipt.source.attemptId !== args.attemptId ||
    receipt.verification?.sha !== (args.servingSha ?? args.sha) ||
    receipt.source.servingSha !==
      (args.servingSha && args.servingSha !== args.sha ? args.servingSha : undefined) ||
    (receipt.source.retiredRelease === true) !== (args.retiredRelease === true) ||
    Boolean(input.operatorRecovery) !==
      (receipt.database !== null && 'operatorReceipt' in receipt.database)
  )
    throw new Error(
      'Database maintenance recovery returned foreign or unverified evidence',
    );
  return { databaseMaintenanceRecovery: receipt };
}
