import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { recoverDeploymentReservations } from '../deployment/reservation-recovery.ts';
import {
  DeploymentReservationRecoveryReceiptSchema,
  DeploymentReservationRecoveryRequestSchema,
} from '../deployment/reservation-recovery-contract.ts';
import { deploymentReservationRecoveryReceiptFile } from '../deployment/reservation-recovery-receipt.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { readReleaseNodeContext } from './runner-node-context.ts';

const ArgumentsSchema = DeploymentReservationRecoveryRequestSchema.extend({
  expectedRevision: z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/u)
    .transform(Number)
    .pipe(z.number().int().nonnegative()),
  nodeStateRoot: ReleaseOptionsSchema.shape.nodeStateRoot,
  nodeProfileFile: ReleaseOptionsSchema.shape.nodeProfileFile,
}).strict();
export function parseDeploymentReservationRecoveryArguments(
  args: string[],
  native: boolean,
) {
  const names: Record<string, string> = {
    '--sha': 'sha',
    '--request': 'requestId',
    '--expected-revision': 'expectedRevision',
    '--expected-digest': 'expectedDigest',
    ...(native
      ? { '--node-state-root': 'nodeStateRoot', '--node-profile-file': 'nodeProfileFile' }
      : {}),
  };
  const values: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    const key = flag ? names[flag] : undefined;
    if (!key || !value || value.startsWith('--') || key in values)
      throw new Error(
        'Usage: recover-deployment-reservations --sha <serving SHA> --request <UUID> --expected-revision <revision> --expected-digest <registry SHA256>',
      );
    values[key] = value;
  }
  return ArgumentsSchema.parse(values);
}
export async function runDeploymentReservationRecoveryCli(
  project: ReleaseProject,
  args: string[],
  targetRoot?: string,
) {
  const { nodeStateRoot, nodeProfileFile, ...request } =
    parseDeploymentReservationRecoveryArguments(args, true);
  const nodeContext = await readReleaseNodeContext(
    { nodeStateRoot, nodeProfileFile },
    project,
    targetRoot,
  );
  console.log(
    JSON.stringify({
      deploymentReservationRecovery: await recoverDeploymentReservations({
        project,
        request,
        nodeContext,
      }),
    }),
  );
}

export async function readDeploymentReservationRecoveryCli(
  project: ReleaseProject,
  args: string[],
  targetRoot?: string,
) {
  if (args.length !== 2 || args[0] !== '--request')
    throw new Error('Usage: read-deployment-reservation-recovery --request <UUID>');
  const requestId = z.uuid().parse(args[1]);
  const context = await readReleaseNodeContext({}, project, targetRoot);
  if (!context.nodeStateRoot) throw new Error('reservation-recovery-node-state-required');
  const receipt = DeploymentReservationRecoveryReceiptSchema.parse(
    JSON.parse(
      await readFile(
        deploymentReservationRecoveryReceiptFile(context.nodeStateRoot, requestId),
        'utf8',
      ),
    ),
  );
  if (
    canonicalJson(receipt.identity) !==
    canonicalJson(resolveReleaseObservationIdentity(project))
  )
    throw new Error('reservation-recovery-receipt-identity-mismatch');
  console.log(JSON.stringify({ deploymentReservationRecovery: receipt }));
}
