import { relative } from 'node:path';
import { type CliCommand, refuse, resolvePath } from './cli-context.ts';
import { findImportBoundaryViolations } from './import-boundary.ts';
import { readPassport } from './passport.ts';

/** `imports <directory>...`: every bare import is declared by the manifest that owns the file. */
export const runImports: CliCommand = async (context) => {
  if (context.options.get('--report') || context.paths.length === 0) {
    return refuse(context, 'Usage: devkit-quality imports <directory> [...]', 2);
  }
  const declaration = await readPassport(context.cwd);
  const violations = await findImportBoundaryViolations(
    context.paths.map((file) => resolvePath(context, file)),
    { root: context.cwd, virtualModules: declaration?.rules?.virtualModules },
  );
  for (const violation of violations) {
    if (violation.specifier.startsWith('virtual:')) {
      context.err(
        `${relative(context.cwd, violation.file)}:${violation.line}  virtual module '${violation.specifier}' has no verified provider in ${relative(context.cwd, violation.manifest)}`,
      );
      continue;
    }
    if (violation.specifier.startsWith('astro:') && violation.packageName !== 'astro') {
      context.err(
        `${relative(context.cwd, violation.file)}:${violation.line}  invalid astro: specifier '${violation.specifier}' in ${relative(context.cwd, violation.manifest)}`,
      );
      continue;
    }
    context.err(
      `${relative(context.cwd, violation.file)}:${violation.line}  ${violation.packageName} is not declared in ${relative(context.cwd, violation.manifest)} (import '${violation.specifier}')`,
    );
  }
  if (violations.length > 0) {
    return refuse(
      context,
      `\n❌ import boundary: ${violations.length} undeclared import(s)`,
      1,
    );
  }
  context.out('✅ import boundary: every bare import is declared');
  return 0;
};
