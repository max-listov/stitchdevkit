import { relative } from 'node:path';
import { type CliCommand, type CliContext, refuse, resolvePath } from './cli-context.ts';
import {
  collectSourceFiles,
  findSemanticFindings,
  type SemanticFinding,
  semanticRule,
} from './semantic-policy.ts';

/** The findings for review and the ones that block, one indented pair of lines each. */
export function printFindings(
  context: CliContext,
  warnings: readonly SemanticFinding[],
  errors: readonly SemanticFinding[],
): void {
  const show = (finding: SemanticFinding) => {
    context.err(
      `  ${relative(context.cwd, resolvePath(context, finding.file))}:${finding.line}  ${finding.detail ?? semanticRule(finding.rule).hint}`,
    );
    context.err(`      ${finding.snippet}`);
  };
  if (warnings.length > 0) {
    context.err(`⚠️  semantic quality: ${warnings.length} findings for review\n`);
    for (const finding of warnings) show(finding);
    context.err('');
  }
  if (errors.length > 0) {
    context.err(`❌ semantic quality: ${errors.length} blocking finding(s)\n`);
    for (const finding of errors) show(finding);
  }
}

/** `scan <path>...`: the semantic findings of the sources, warnings for review and errors that block. */
export const runScan: CliCommand = async (context) => {
  if (context.options.has('--report')) {
    return refuse(context, 'scan does not accept --report', 2);
  }
  const files = await collectSourceFiles(
    context.paths.map((path) => resolvePath(context, path)),
    { policySources: true },
  );
  const findings = findSemanticFindings(files);
  const warnings = findings.filter((finding) => finding.severity === 'warning');
  const errors = findings.filter((finding) => finding.severity === 'error');
  printFindings(context, warnings, errors);
  if (errors.length === 0) {
    context.out(`✅ semantic quality: no blocking findings (${files.length} files)`);
    return 0;
  }
  return 1;
};
