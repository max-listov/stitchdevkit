import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';

export const DevkitEnvListOutputSchema = z.strictObject({
  schema: z.literal('devkit-env-list/v1'),
  source: z.enum(['file', 'node-local', 'node-ssh', 'declaration-only']),
  target: z.string().min(1),
  declaredSecrets: z.array(z.string().min(1)),
  declaredPlain: z.array(z.string().min(1)),
  keys: z.array(z.string().min(1)),
});
export type DevkitEnvListOutput = z.infer<typeof DevkitEnvListOutputSchema>;

export const DevkitEnvSetOutputSchema = z.strictObject({
  schema: z.literal('devkit-env-set/v1'),
  target: z.string().min(1),
  mode: z.literal('0600'),
  updatedKeys: z.array(z.string().min(1)),
  addedKeys: z.array(z.string().min(1)),
  totalKeys: z.number().int().nonnegative(),
});
export type DevkitEnvSetOutput = z.infer<typeof DevkitEnvSetOutputSchema>;

export const DevkitEnvUnsetOutputSchema = z.strictObject({
  schema: z.literal('devkit-env-unset/v1'),
  target: z.string().min(1),
  mode: z.literal('0600'),
  removedKeys: z.array(z.string().min(1)),
  absentKeys: z.array(z.string().min(1)),
  totalKeys: z.number().int().nonnegative(),
});
export type DevkitEnvUnsetOutput = z.infer<typeof DevkitEnvUnsetOutputSchema>;

export const DevkitEnvDiffOutputSchema = z.strictObject({
  schema: z.literal('devkit-env-diff/v1'),
  target: z.string().min(1),
  source: z.enum(['file', 'node-local', 'node-ssh']),
  present: z.array(z.string().min(1)),
  missingOnNode: z.array(z.string().min(1)),
  extraOnNode: z.array(z.string().min(1)),
  inSync: z.boolean(),
});
export type DevkitEnvDiffOutput = z.infer<typeof DevkitEnvDiffOutputSchema>;

export const DevkitEnvOutputSchema = z.discriminatedUnion('schema', [
  DevkitEnvListOutputSchema,
  DevkitEnvSetOutputSchema,
  DevkitEnvUnsetOutputSchema,
  DevkitEnvDiffOutputSchema,
]);
export type DevkitEnvOutput = z.infer<typeof DevkitEnvOutputSchema>;

export const DeploymentEnvKeysReadSchema = z.strictObject({
  schema: z.literal('deployment-env-keys-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  present: z.boolean(),
  keys: z.array(z.string().min(1)),
});
export type DeploymentEnvKeysRead = z.infer<typeof DeploymentEnvKeysReadSchema>;

export const DEVKIT_ENV_USAGE = [
  'Usage: devkit env <list|set|unset|diff> [options]',
  '',
  'Manage deployment environment files without ever printing secret values.',
  '',
  'Subcommands:',
  '  list   [--file <path>] [--local] [-e <env>] [--json]               list key names only',
  '  set    [KEY=VALUE ... | KEY --stdin | --stdin | --from-file <path>]',
  '         [--file <path>] [--local] [-e <env>] [--json]               write keys atomically (mode 0600)',
  '  unset  <KEY...> [--file <path>] [--local] [-e <env>] [--json]      remove keys atomically (mode 0600)',
  '  diff   [--file <path>] [--node-file <path>] [--local] [-e <env>] [--json]',
  '         compare declared/local keys with keys on the target node (names only)',
].join('\n');

/** Format any `devkit env` result for humans; never includes secret values. */
export function formatEnvHuman(output: DevkitEnvOutput): string {
  if (output.schema === 'devkit-env-list/v1') {
    const lines = [`Environment keys (${output.source}: ${output.target})`];
    if (output.keys.length === 0) lines.push('  (no keys set)');
    else for (const key of output.keys) lines.push(`  ${key}`);
    if (output.declaredSecrets.length > 0) {
      lines.push(`Declared secrets: ${output.declaredSecrets.join(', ')}`);
    }
    if (output.declaredPlain.length > 0) {
      lines.push(`Declared plain: ${output.declaredPlain.join(', ')}`);
    }
    return lines.join('\n');
  }
  if (output.schema === 'devkit-env-set/v1') {
    const changed = [...output.addedKeys, ...output.updatedKeys].sort();
    return `✓ Updated ${output.target} (mode ${output.mode}): ${changed.join(', ')} (${output.totalKeys} total key(s))`;
  }
  if (output.schema === 'devkit-env-unset/v1') {
    const removed =
      output.removedKeys.length > 0 ? output.removedKeys.join(', ') : '(none present)';
    return `✓ Updated ${output.target} (mode ${output.mode}): removed ${removed} (${output.totalKeys} total key(s))`;
  }
  const lines = [`Environment diff (${output.source}: ${output.target})`];
  lines.push(
    `  present: ${output.present.length > 0 ? output.present.join(', ') : '(none)'}`,
  );
  lines.push(
    `  missing on node: ${output.missingOnNode.length > 0 ? output.missingOnNode.join(', ') : '(none)'}`,
  );
  lines.push(
    `  extra on node: ${output.extraOnNode.length > 0 ? output.extraOnNode.join(', ') : '(none)'}`,
  );
  if (output.missingOnNode.length > 0) {
    lines.push(`Next: devkit env set ${output.missingOnNode[0]} --stdin`);
  }
  return lines.join('\n');
}
