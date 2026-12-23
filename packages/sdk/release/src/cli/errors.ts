import { z } from 'zod';
import { componentSelectionNextCommand } from '../plan/component-selection.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  type FailedRoleLogTail,
  FailedRoleLogTailSchema,
  formatFailedRoleLogTails,
  readAttachedFailedRoleLogs,
} from './failed-role-logs.ts';

export const DevkitCliErrorSchema = z.strictObject({
  schema: z.literal('devkit-cli-error/v1'),
  command: z.string().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
  nextCommand: z.string().min(1),
  failedRoleLogs: z.array(FailedRoleLogTailSchema).optional(),
});
export type DevkitCliError = z.infer<typeof DevkitCliErrorSchema>;

/** Extract a stable refusal code from an error instance or message prefix. */
export function extractCliErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = Reflect.get(error, 'code');
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /^([a-z][a-z0-9-]{2,}):\s/u.exec(message.trim());
  return match?.[1] ?? 'cli-error';
}

/** Nested subcommands exposed only under `devkit release <subcommand>`, never top-level `devkit <subcommand>`. */
const NESTED_RELEASE_COMMANDS: ReadonlySet<string> = new Set([
  'gate',
  'epoch',
  'bundle',
  'adopt',
  'first-host',
  'desktop',
  'release-run',
]);

/**
 * Refusals about the release notes a changelog holds. Each is fixed in the changelog, and
 * `devkit check` judges the tree's notes as the deploy does in seconds, before a gate is spent.
 */
const RELEASE_NOTES_REFUSALS: ReadonlySet<string> = new Set([
  'release-content-notes-not-declared',
  'release-content-summary-missing',
  'release-content-summary-invalid',
  'release-content-summary-mismatch',
  'product-notes-missing-or-ambiguous',
  'product-notes-must-describe-the-release',
]);

/** Suggest a concrete next `devkit ...` command for a CLI error. */
export function suggestNextCommand(command: string, error: unknown): string {
  const code = extractCliErrorCode(error);

  if (code === 'deployment-binding-missing' || code === 'deployment-binding-invalid') {
    return 'devkit bind production --node <ssh-alias>';
  }
  if (
    code === 'deployment-binding-environment-undeclared' ||
    code === 'runner-environment-mismatch' ||
    code === 'app-environment-undeclared' ||
    code === 'app-environment-required'
  ) {
    return 'devkit explain';
  }
  if (
    code === 'rollback-no-previous-release' ||
    code === 'rollback-target-runner-missing' ||
    code === 'serving-composition-unsettled' ||
    code === 'serving-composition-invalid'
  ) {
    return 'devkit releases';
  }
  if (code === 'rollback-no-active-release') {
    return 'devkit setup';
  }
  if (code === 'rollback-unfinished' || code === 'fresh-verification-failed') {
    return 'devkit deploy verify';
  }
  if (code === 'node-profile-missing' || code === 'node-profile-invalid') {
    return 'devkit node-policy write --file node-profile.json';
  }
  if (code === 'release-declaration-missing') {
    return 'devkit doctor';
  }
  if (
    code === 'release-project-install-required' ||
    code === 'quality-project-install-required' ||
    code === 'land-project-install-required' ||
    code === 'installable-project-install-required'
  ) {
    return 'bun install';
  }
  if (code === 'dev-stand-declaration-missing') {
    return 'devkit dev --help';
  }
  if (code === 'dev-stand-logs-output-budget-exceeded') {
    return 'devkit dev logs <role> -n <fewer lines> --since <shorter window> --match <text>';
  }
  if (code.startsWith('quick-run-')) {
    return 'devkit process list';
  }
  if (code.startsWith('env-') || code === 'environment-missing') {
    return 'devkit env list';
  }
  if (code.startsWith('prisma-')) {
    return 'devkit prisma generate';
  }
  if (code === 'unknown-command' || command === '' || command === 'devkit') {
    return 'devkit --help';
  }
  if (RELEASE_NOTES_REFUSALS.has(code)) return 'devkit check';
  if (code === 'component-selection-refused') {
    const next = componentSelectionNextCommand(
      error instanceof Error ? error.message : String(error),
    );
    if (next !== undefined) return next;
  }
  if (command === 'deploy' || command === 'setup' || command === 'release') {
    if (
      code === 'verification-failed' ||
      code === 'activation-failed' ||
      code === 'runtime-error' ||
      readAttachedFailedRoleLogs(error).length > 0
    ) {
      return 'devkit rollback';
    }
    return `devkit ${command} --help`;
  }
  if (NESTED_RELEASE_COMMANDS.has(command)) {
    return `devkit release ${command} --help`;
  }
  return `devkit ${command} --help`;
}

/** Format a CLI error cleanly with an actionable `Next:` command and any failed role log tails. */
export function formatCliError(input: {
  readonly command: string;
  readonly message: string;
  readonly nextCommand?: string;
  readonly failedRoleLogs?: readonly FailedRoleLogTail[];
}): string {
  const cleanMessage = input.message
    .split(/\r?\n/u)
    .map((line) => sanitizeTerminalText(line))
    .join('\n')
    .trim();
  const nextCommand = sanitizeTerminalText(
    input.nextCommand ?? suggestNextCommand(input.command, new Error(input.message)),
  );
  const lines = [`error: ${cleanMessage}`];
  if (input.failedRoleLogs && input.failedRoleLogs.length > 0) {
    lines.push(...formatFailedRoleLogTails(input.failedRoleLogs));
  }
  lines.push(`Next: ${nextCommand}`);
  return `${lines.join('\n')}\n`;
}

/** Format an unknown thrown error into a structured `DevkitCliError` payload. */
export function buildCliErrorPayload(input: {
  readonly command: string;
  readonly error: unknown;
  readonly nextCommand?: string;
  readonly failedRoleLogs?: readonly FailedRoleLogTail[];
}): DevkitCliError {
  const message =
    input.error instanceof Error ? input.error.message : String(input.error);
  const failedRoleLogs =
    input.failedRoleLogs && input.failedRoleLogs.length > 0
      ? [...input.failedRoleLogs]
      : readAttachedFailedRoleLogs(input.error);
  return DevkitCliErrorSchema.parse({
    schema: 'devkit-cli-error/v1',
    command: input.command || 'devkit',
    code: extractCliErrorCode(input.error),
    message: sanitizeTerminalText(message),
    nextCommand:
      input.nextCommand ?? suggestNextCommand(input.command || 'devkit', input.error),
    ...(failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
  });
}
