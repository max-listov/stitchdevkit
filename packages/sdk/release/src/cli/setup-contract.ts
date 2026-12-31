import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { DnsRecordSchema } from '../node/address/issue-address.ts';
import { ReleaseCommandResultSchema } from '../release/result-schema.ts';
import { formatCliError } from './errors.ts';
import { FailedRoleLogTailSchema } from './failed-role-logs.ts';

export const DevkitSetupStageSchema = z.strictObject({
  stage: z.enum(['bind', 'address', 'first-host', 'env', 'deploy']),
  status: z.enum(['succeeded', 'skipped', 'failed']),
  detail: z.string().min(1),
});
export type DevkitSetupStage = z.infer<typeof DevkitSetupStageSchema>;

export const DevkitSetupOutputSchema = z.strictObject({
  schema: z.literal('devkit-setup/v1'),
  status: z.enum(['succeeded', 'failed']),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  target: z.string().min(1),
  activeSha: GitShaSchema.nullable(),
  stages: z.array(DevkitSetupStageSchema),
  /** Where the release is opened, for the names the node issued a certificate for. */
  addresses: z.array(z.url()).optional(),
  /** The records to add where the domain is managed, when a name does not lead to the node yet. */
  records: z.array(DnsRecordSchema).optional(),
  code: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  nextCommand: z.string().min(1).optional(),
  failedRoleLogs: z.array(FailedRoleLogTailSchema).optional(),
  deployResult: ReleaseCommandResultSchema.optional(),
});
export type DevkitSetupOutput = z.infer<typeof DevkitSetupOutputSchema>;

interface ParsedSetupArgs {
  readonly help: boolean;
  readonly node?: string;
  readonly local: boolean;
  readonly envFile?: string;
  readonly dirty: boolean;
  readonly json: boolean;
}

export function parseSetupArgs(args: readonly string[]): ParsedSetupArgs {
  let node: string | undefined;
  let local = false;
  let envFile: string | undefined;
  let dirty = false;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      return { help: true, local: false, dirty: false, json: false };
    }
    if (token === '--local') {
      local = true;
    } else if (token === '--dirty') {
      dirty = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--node') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('setup-args-invalid: --node requires an SSH alias');
      }
      node = value;
      index += 1;
    } else if (token === '--env-file') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('setup-args-invalid: --env-file requires a file path');
      }
      envFile = value;
      index += 1;
    } else {
      throw new Error(`setup-args-invalid: unknown option ${token}`);
    }
  }
  return {
    help: false,
    ...(node !== undefined ? { node } : {}),
    local,
    ...(envFile !== undefined ? { envFile } : {}),
    dirty,
    json,
  };
}

export function renderSetupHuman(output: DevkitSetupOutput): string {
  const lines = [
    `Setup ${output.projectId} (${output.environment}) @ ${output.target}: ${output.status}`,
    ...output.stages.map(
      (entry) =>
        `  ${entry.status === 'succeeded' ? '✓' : entry.status === 'skipped' ? '·' : '✗'} ${entry.stage}: ${entry.detail}`,
    ),
  ];
  if (output.status === 'succeeded') {
    if (output.activeSha) lines.push(`Active release: ${output.activeSha.slice(0, 7)}`);
    for (const address of output.addresses ?? []) lines.push(`Open: ${address}`);
    return lines.join('\n');
  }
  if (output.records && output.records.length > 0)
    lines.push(
      'DNS records to add:',
      ...output.records.map(({ name, type, value }) => `  ${name}  ${type}  ${value}`),
    );
  lines.push(
    formatCliError({
      command: 'setup',
      message: `${output.code ?? 'setup-failed'}: ${output.reason ?? 'setup did not complete'}`,
      ...(output.nextCommand ? { nextCommand: output.nextCommand } : {}),
      ...(output.failedRoleLogs ? { failedRoleLogs: output.failedRoleLogs } : {}),
    }).trimEnd(),
  );
  return lines.join('\n');
}
