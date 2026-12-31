import path from 'node:path';
import { z } from 'zod';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { SshAgentPolicySchema } from '../contract/ssh-agent-policy.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import type { RetiredHandoffLocalLocation } from './retired-handoff.ts';

export const REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS = 15;

function hasAsciiControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

const SafeRemoteHostSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) => !value.startsWith('-') && !hasAsciiControlOrSpace(value),
    'sshHost must be a non-empty host name without leading "-" or whitespace/control characters',
  );

export const RetiredHandoffNodeTargetSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('local'),
  }),
  z.strictObject({
    mode: z.literal('ssh'),
    sshHost: SafeRemoteHostSchema,
    sshAgent: SshAgentPolicySchema.optional(),
  }),
]);

export async function resolveAuthoritativeLocalLocation(
  override?: RetiredHandoffLocalLocation,
): Promise<RetiredHandoffLocalLocation> {
  if (override) return override;
  const profileFile = await resolveHostAppsProfileFile({});
  const profile = await readHostAppsProfile({ profileFile });
  return {
    stateRoot: profile.stateRoot,
    catalogFile: path.join(profile.stateRoot, 'catalog.json'),
    observationStateRoot: nodeObservationStateRootForContext({
      stateRoot: profile.stateRoot,
      profileFile,
    }),
  };
}

export async function queryRemoteRetirementState(input: {
  target: { readonly sshHost: string; readonly sshAgent?: 'allowed' | 'none' };
  identity: ReleaseObservationIdentity;
  remoteCommand?: string;
  controlMaster: 'auto' | 'no';
  signal?: AbortSignal;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const remote = await targetSsh({
    ssh: input.remoteCommand ?? 'ssh',
    target: input.target,
    remote: buildRemoteShellCommand([
      'apps',
      'deployment-retirement-state',
      input.identity.projectId,
      input.identity.deploymentId,
      input.identity.environment,
      '--json',
    ]),
    headless: { connectTimeoutSeconds: REMOTE_VERIFY_CONNECT_TIMEOUT_SECONDS },
    controlMaster: input.controlMaster,
  });
  return runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: process.cwd(),
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
}
