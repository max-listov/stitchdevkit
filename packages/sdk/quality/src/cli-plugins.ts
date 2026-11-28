import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import { COVERAGE_REFUSAL, reportRuleCoverage } from './cli-policy-coverage.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { materialisedPolicyDirectory } from './policy-config.ts';
import {
  deferredRules,
  readPolicyDeclaration,
  ruleCoverageProblems,
} from './policy-declaration.ts';
import { materialisePolicy, packagePluginPath, templateNames } from './policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from './policy-restricted-imports.ts';

/** `plugins [directory]`: write the rules that depend on the project's boundaries, and the restricted-imports configuration, where the linter reads them; every other rule is read from the installed package. */
export const runPlugins: CliCommand = async (context) => {
  if (context.options.get('--report') || context.paths.length > 1) {
    return refuse(context, 'Usage: devkit-quality plugins [output-directory]', 2);
  }
  /*
   * Where this project's configuration says the rules are read from, so
   * materialising without an argument cannot write them somewhere the linter
   * never looks.
   */
  const shown = context.paths[0] ?? materialisedPolicyDirectory('biome.json');
  const outputDirectory = resolvePath(context, shown);
  let declaration: Awaited<ReturnType<typeof readPolicyDeclaration>>;
  try {
    declaration = await readPolicyDeclaration(context.cwd);
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  const coverage = ruleCoverageProblems(declaration, templateNames(context.packageRoot));
  if (coverage.length > 0) {
    reportRuleCoverage(context, coverage);
    return refuse(context, COVERAGE_REFUSAL, 1);
  }
  const materialised = materialisePolicy({
    declaration,
    packageRoot: context.packageRoot,
  });
  await mkdir(outputDirectory, { recursive: true });
  for (const [name, content] of materialised) {
    await Bun.write(join(outputDirectory, name), content);
  }
  /* A rule the package provides, or that is no longer adopted, must leave no file behind: one left
   * on disk is a copy that drifts from the package or a rule waiting to be listed again by hand. */
  for (const entry of await readdir(outputDirectory)) {
    if (entry.endsWith('.grit') && !materialised.has(entry)) {
      await rm(join(outputDirectory, entry));
    }
  }
  /*
   * The one rule that is configuration rather than a plugin, written beside
   * them. A module specifier arrives in fifteen shapes and any number of
   * specifiers; Biome's own rule recognises the specifier, and an override per
   * declared boundary carries the packages that boundary does not exempt.
   */
  await Bun.write(
    join(outputDirectory, RESTRICTED_IMPORTS_FILE),
    renderRestrictedImports(declaration),
  );
  const deferred = deferredRules(declaration);
  context.out(
    `✅ policy materialised into ${shown}: ${materialised.size} rule(s) parametrised by ${PASSPORT_FILE} and ${RESTRICTED_IMPORTS_FILE}`,
  );
  context.out(
    `   the other adopted rules are read from the package: list them in biome.json as ${packagePluginPath('<rule>.grit')}`,
  );
  if (deferred.length > 0) {
    context.out(`   deferred, not materialised: ${deferred.join(', ')}`);
  }
  return 0;
};
