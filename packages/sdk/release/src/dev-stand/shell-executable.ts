import path from 'node:path';

const FORBIDDEN_SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'env',
]);

/** Whether the basename of `executablePath` names a forbidden shell interpreter or `env`. */
export function isForbiddenShellExecutable(executablePath: string): boolean {
  const base = path.posix.basename(executablePath).toLowerCase();
  return FORBIDDEN_SHELL_EXECUTABLES.has(base);
}
