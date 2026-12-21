import type { CliContext } from './cli-context.ts';

/** The same argument boundary for the real check and static declaration inspection. */
export function checkArgumentRefusal(
  input: Pick<CliContext, 'options' | 'paths'>,
): string | null {
  if (input.options.has('--report') || input.paths.includes('--receipt'))
    return '--report and --receipt are retired: check scans the tree itself and writes no report. Delete .devkit/quality.json and run: devkit-quality check';
  if (input.paths.length > 0)
    return 'Usage: devkit-quality check [--private-names <file>] (what to scan is declared as rules.scan.roots in .passport.json)';
  return null;
}
