import type { CliContext } from './cli-context.ts';

/** Why the check does not start with these arguments, or `null`. */
export function checkArgumentRefusal(
  input: Pick<CliContext, 'options' | 'paths'>,
): string | null {
  if (input.options.has('--report') || input.paths.includes('--receipt'))
    return '--report and --receipt are retired: check scans the tree itself and writes no report. Delete .devkit/quality.json and run: devkit quality check';
  if (input.paths.length > 0)
    return 'Usage: devkit quality check [--fresh] [--private-names <file>] (what to scan is declared as rules.scan.roots in .passport.json)';
  return null;
}
