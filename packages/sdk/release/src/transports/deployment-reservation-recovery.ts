import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type DeploymentReservationRecoveryRequest,
  DeploymentReservationRecoveryRequestSchema,
  DeploymentReservationRecoveryResultSchema,
} from '../deployment/reservation-recovery-contract.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { runServingRunner } from './serving-runner.ts';

/** The native owner performs the correction and returns the stored receipt independently. */
export async function recoverServingDeploymentReservations(input: {
  config: ReleaseDeployConfig;
  request: DeploymentReservationRecoveryRequest;
  executables?: { ssh?: string; scp?: string };
}) {
  const request = DeploymentReservationRecoveryRequestSchema.parse(input.request);
  const args = [
    '--sha',
    request.sha,
    '--request',
    request.requestId,
    '--expected-revision',
    String(request.expectedRevision),
    '--expected-digest',
    request.expectedDigest,
  ];
  const result = await runServingRunner({
    config: input.config,
    command: buildRemoteShellCommand(['recover-deployment-reservations', ...args]),
    lock: false,
    purpose: 'deployment reservation recovery',
    executables: input.executables,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `Deployment reservation recovery failed: ${result.stderr.trim().slice(-2000)}`,
    );
  if (result.sha !== request.sha)
    throw new Error(
      'Deployment reservation recovery serving SHA changed before execution',
    );
  const terminal = DeploymentReservationRecoveryResultSchema.parse(
    JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''),
  ).deploymentReservationRecovery;
  // The fixed read command locates the node-owned receipt through its own profile.
  const read = await runServingRunner({
    config: input.config,
    command: buildRemoteShellCommand([
      'read-deployment-reservation-recovery',
      '--request',
      request.requestId,
    ]),
    lock: false,
    purpose: 'deployment reservation recovery receipt',
    executables: input.executables,
  });
  if (read.exitCode !== 0 || read.sha !== request.sha)
    throw new Error('Deployment reservation recovery receipt read failed');
  const receipt = DeploymentReservationRecoveryResultSchema.parse(
    JSON.parse(read.stdout.trim().split('\n').at(-1) ?? ''),
  ).deploymentReservationRecovery;
  const { digest, ...body } = receipt;
  if (
    digest !== canonicalDigest(body) ||
    digest !== terminal.digest ||
    canonicalJson(receipt.request) !== canonicalJson(request) ||
    canonicalJson(receipt.identity) !==
      canonicalJson(resolveReleaseObservationIdentity(input.config.project))
  )
    throw new Error('Deployment reservation recovery returned foreign evidence');
  return receipt;
}
