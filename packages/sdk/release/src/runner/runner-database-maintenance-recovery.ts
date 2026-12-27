import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { recoverDatabaseMaintenanceCommandRefusal } from '../deployment/database-maintenance-command-refusal.ts';
import { acknowledgeDatabaseMaintenanceOperatorRecovery } from '../deployment/database-maintenance-operator-recovery.ts';
import {
  recoverDatabaseMaintenance,
  recoverDatabaseMaintenanceBeforeMutation,
} from '../deployment/database-maintenance-recovery.ts';
import { previewDatabaseMaintenanceRecovery } from '../deployment/database-maintenance-recovery-preview.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { readReleaseNodeContext } from './runner-node-context.ts';

const ArgumentsSchema = z.strictObject({
  sha: GitShaSchema,
  servingSha: GitShaSchema.optional(),
  attemptId: z.uuid(),
  retiredRelease: z.literal(true).optional(),
  releaseRoot: z.string().min(1).optional(),
  dryRun: z.literal(true).optional(),
  operatorRecovery: z.literal(true).optional(),
  operatorReceipt: z.string().min(1).optional(),
  operatorReceiptDigest: Sha256HexSchema.optional(),
  nodeStateRoot: ReleaseOptionsSchema.shape.nodeStateRoot,
  nodeProfileFile: ReleaseOptionsSchema.shape.nodeProfileFile,
});

export function parseDatabaseMaintenanceRecoveryArguments(
  args: string[],
  native: boolean,
) {
  const names: Record<string, string> = {
    '--sha': 'sha',
    '--serving-sha': 'servingSha',
    '--attempt': 'attemptId',
    '--release-root': 'releaseRoot',
    '--operator-receipt': 'operatorReceipt',
    '--operator-receipt-sha256': 'operatorReceiptDigest',
    ...(native
      ? { '--node-state-root': 'nodeStateRoot', '--node-profile-file': 'nodeProfileFile' }
      : {}),
  };
  const switches: Record<string, 'retiredRelease' | 'dryRun' | 'operatorRecovery'> = {
    '--release-retired': 'retiredRelease',
    '--dry-run': 'dryRun',
    '--acknowledge-operator-recovery': 'operatorRecovery',
  };
  const usage =
    'Usage: recover-database-maintenance --sha <failed SHA> --attempt <failed attempt UUID> [--serving-sha <restored predecessor SHA>] [--release-retired --release-root <directory rebuilt from the failed commit>] [--acknowledge-operator-recovery --operator-receipt <private relative path> --operator-receipt-sha256 <SHA256>] [--dry-run]';
  const values: Record<string, string | true> = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? '';
    const switchKey = switches[flag];
    if (switchKey) {
      if (switchKey in values) throw new Error(usage);
      values[switchKey] = true;
      continue;
    }
    index += 1;
    const value = args[index];
    const key = names[flag];
    if (!key || !value || value.startsWith('--') || key in values) throw new Error(usage);
    values[key] = value;
  }
  const parsed = ArgumentsSchema.parse(values);
  if (
    Boolean(parsed.operatorRecovery) !== Boolean(parsed.operatorReceipt) ||
    Boolean(parsed.operatorRecovery) !== Boolean(parsed.operatorReceiptDigest) ||
    (parsed.operatorRecovery && (!parsed.servingSha || parsed.retiredRelease))
  )
    throw new Error(
      'Operator acknowledgement requires --serving-sha, --operator-receipt and --operator-receipt-sha256; retired releases are refused',
    );
  if (parsed.retiredRelease && !parsed.servingSha)
    throw new Error('--release-retired requires --serving-sha');
  if (Boolean(parsed.retiredRelease) !== (parsed.releaseRoot !== undefined))
    throw new Error('--release-retired and --release-root are given together');
  if (parsed.releaseRoot !== undefined && !path.isAbsolute(parsed.releaseRoot))
    throw new Error('--release-root must be an absolute path');
  return parsed;
}

export async function runDatabaseMaintenanceRecoveryCli(
  project: ReleaseProject,
  args: string[],
  targetRoot?: string,
) {
  const input = parseDatabaseMaintenanceRecoveryArguments(args, true);
  const nodeContext = await readReleaseNodeContext(
    {
      nodeStateRoot: input.nodeStateRoot,
      nodeProfileFile: input.nodeProfileFile,
    },
    project,
    targetRoot,
  );
  const request = {
    project,
    sha: input.sha,
    servingSha: input.servingSha,
    attemptId: input.attemptId,
    retiredReleaseRoot: input.releaseRoot,
    nodeContext,
  };
  if (input.operatorRecovery) {
    if (!input.servingSha || !input.operatorReceipt || !input.operatorReceiptDigest)
      throw new Error('Operator recovery acknowledgement arguments are incomplete');
    console.log(
      JSON.stringify(
        await acknowledgeDatabaseMaintenanceOperatorRecovery({
          ...request,
          servingSha: input.servingSha,
          operatorReceipt: input.operatorReceipt,
          operatorReceiptDigest: input.operatorReceiptDigest,
          dryRun: input.dryRun === true,
        }),
      ),
    );
    return;
  }
  const beforeMutation = await recoverDatabaseMaintenanceBeforeMutation({
    project,
    sha: input.sha,
    servingSha: input.servingSha,
    attemptId: input.attemptId,
    dryRun: input.dryRun === true,
    nodeContext,
  });
  if (beforeMutation !== null) {
    console.log(
      JSON.stringify({ databaseMaintenancePreMutationRecovery: beforeMutation }),
    );
    return;
  }
  const commandRefusal = await recoverDatabaseMaintenanceCommandRefusal({
    ...request,
    dryRun: input.dryRun === true,
  });
  if (commandRefusal !== null) {
    console.log(JSON.stringify(commandRefusal));
    return;
  }
  if (input.dryRun) {
    console.log(
      JSON.stringify({
        databaseMaintenanceRecoveryPreview:
          await previewDatabaseMaintenanceRecovery(request),
      }),
    );
    return;
  }
  const receipt = await recoverDatabaseMaintenance(request);
  console.log(JSON.stringify({ databaseMaintenanceRecovery: receipt }));
}
