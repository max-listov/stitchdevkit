import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import type {
  RetiredDeploymentHandoff,
  RetiredHandoffLocalLocation,
} from './retired-handoff.ts';
import { RetiredDeploymentHandoffSchema } from './retired-handoff.ts';
import {
  REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS,
  resolveAuthoritativeLocalLocation,
} from './retired-handoff-node.ts';
import {
  type DeploymentRetiredManifestResult,
  DeploymentRetiredManifestResultSchema,
  readRetiredDeploymentArtifactManifest,
} from './retired-manifest.ts';

/** Fetch a relocated artifact channel manifest through the node's retirement guard. */
export async function fetchRetiredDeploymentArtifactManifest(
  handoff: RetiredDeploymentHandoff,
  input: {
    readonly distributionDir: string;
    readonly relativePath: string;
  },
  options?: {
    readonly signal?: AbortSignal;
    readonly remoteCommand?: string;
    readonly localLocation?: RetiredHandoffLocalLocation;
  },
): Promise<DeploymentRetiredManifestResult> {
  const validated = RetiredDeploymentHandoffSchema.parse(handoff);
  let result: DeploymentRetiredManifestResult;
  if (validated.nodeTarget.mode === 'local') {
    const location = await resolveAuthoritativeLocalLocation(options?.localLocation);
    result = await readRetiredDeploymentArtifactManifest({
      ...location,
      identity: validated.identity,
      distributionDir: input.distributionDir,
      relativePath: input.relativePath,
    });
  } else {
    const remote = await targetSsh({
      ssh: options?.remoteCommand ?? 'ssh',
      target: validated.nodeTarget,
      remote: buildRemoteShellCommand([
        'apps',
        'deployment-retired-manifest',
        validated.identity.projectId,
        validated.identity.deploymentId,
        validated.identity.environment,
        '--distribution-dir',
        input.distributionDir,
        '--relative-path',
        input.relativePath,
        '--json',
      ]),
      headless: { connectTimeoutSeconds: REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS },
      controlMaster: 'no',
    });
    const response = await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: process.cwd(),
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (response.exitCode !== 0 && response.exitCode !== 1) {
      throw new Error(
        `retired-deployment-manifest-node-check-failed: exit ${response.exitCode}: ${response.stderr || response.stdout}`,
      );
    }
    result = DeploymentRetiredManifestResultSchema.parse(JSON.parse(response.stdout));
  }

  if (result.status !== 'refused') {
    if (canonicalJson(result.identity) !== canonicalJson(validated.identity)) {
      throw new Error('retired-deployment-manifest-identity-mismatch');
    }
    if (path.resolve(result.runtimeRoot) !== path.resolve(validated.runtimeRoot)) {
      throw new Error('retired-deployment-manifest-root-mismatch');
    }
    if (result.retiredReleaseSha !== validated.retiredReleaseSha) {
      throw new Error('retired-deployment-manifest-sha-mismatch');
    }
    if (result.receiptDigest !== validated.retirement.receiptDigest) {
      throw new Error('retired-deployment-manifest-digest-mismatch');
    }
  }
  return result;
}
