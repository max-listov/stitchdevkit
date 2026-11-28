import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  describeBiomeProfileReport,
  inspectNextBiomeProfile,
} from './biome-profile-report.ts';
import { type CliCommand, describeFailure, refuse, resolvePath } from './cli-context.ts';
import { COVERAGE_REFUSAL, reportRuleCoverage } from './cli-policy-coverage.ts';
import { inspectFrontendQueryBoundary } from './frontend-query-boundary.ts';
import {
  describePolicyProblem,
  inspectMaterialisedPolicy,
  inspectPolicyConfiguration,
  materialisedPolicyDirectory,
} from './policy-config.ts';
import {
  deferredRules,
  readPolicyDeclaration,
  ruleCoverageProblems,
} from './policy-declaration.ts';
import { templateNames } from './policy-plugins.ts';
import {
  presetDuplicates,
  removeConfigurationPaths,
} from './policy-preset-duplicates.ts';

/** `policy [biome.json] [--write]`: is the declared policy active in the configuration the linter reads, rule by rule; `--write` deletes the values that repeat the preset. */
export const runPolicy: CliCommand = async (context) => {
  if (context.options.get('--report') || context.paths.length > 1) {
    return refuse(context, 'Usage: devkit-quality policy [biome.json]', 2);
  }
  const configPath = context.paths[0] ?? 'biome.json';
  const configFile = resolvePath(context, configPath);
  let declaration: Awaited<ReturnType<typeof readPolicyDeclaration>>;
  try {
    declaration = await readPolicyDeclaration(context.cwd);
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  const coverage = ruleCoverageProblems(declaration, templateNames(context.packageRoot));
  reportRuleCoverage(context, coverage);
  const repeated = presetDuplicates({
    configPath: configFile,
    packageRoot: context.packageRoot,
  });
  if (repeated.length > 0 && context.options.has('--write')) {
    writeFileSync(
      configFile,
      removeConfigurationPaths(readFileSync(configFile, 'utf8'), repeated),
    );
    context.out(
      `removed ${repeated.length} value(s) from ${configPath} that repeat the preset`,
    );
  }
  const problems = inspectPolicyConfiguration({ configPath: configFile, declaration });
  problems.push(
    ...inspectMaterialisedPolicy({
      declaration,
      /* The directory the configuration points at, not the conventional one:
       * looking elsewhere would read "no rules on disk" as "nothing adopted". */
      pluginDirectory: resolve(
        dirname(configFile),
        materialisedPolicyDirectory(configFile),
      ),
    }),
  );
  const queryFindings = declaration.boundaries.frontendQuery
    ? await inspectFrontendQueryBoundary({
        root: context.cwd,
        declaration: declaration.boundaries.frontendQuery,
      })
    : [];
  if (coverage.length > 0) return refuse(context, COVERAGE_REFUSAL, 1);
  const stillRepeated = context.options.has('--write')
    ? []
    : repeated.map((entry) => entry.join('.'));
  if (stillRepeated.length > 0) {
    context.err(
      `  ${configPath} repeats ${stillRepeated.length} value(s) the preset already sets (${stillRepeated.slice(0, 3).join(', ')}${stillRepeated.length > 3 ? ', …' : ''}): run devkit-quality policy --write`,
    );
  }
  for (const problem of problems) context.err(`  ${describePolicyProblem(problem)}`);
  for (const finding of queryFindings) {
    context.err(`  ${finding.file}:${finding.line} ${finding.kind}: ${finding.detail}`);
  }
  if (problems.length > 0 || queryFindings.length > 0 || stillRepeated.length > 0) {
    return refuse(
      context,
      `\n❌ policy is not active in ${configPath}: ${problems.length + queryFindings.length + stillRepeated.length} problem(s). A lint run with this configuration proves nothing about these rules.`,
      1,
    );
  }
  const deferred = deferredRules(declaration);
  context.out(
    `✅ policy active in ${configPath}: preset extended, every adopted rule declared and unmodified`,
  );
  if (deferred.length > 0) {
    context.out(`   deferred by declaration: ${deferred.join(', ')}`);
  }
  return 0;
};

/** `policy-profile [paths...] [--write]`: the Biome profile the code would pass, reported or written. */
export const runPolicyProfile: CliCommand = async (context) => {
  if (context.options.get('--report')) {
    return refuse(
      context,
      'Usage: devkit-quality policy-profile [paths...] [--write]',
      2,
    );
  }
  try {
    const declaration = await readPolicyDeclaration(context.cwd);
    const report = await inspectNextBiomeProfile({
      root: context.cwd,
      packageRoot: context.packageRoot,
      current: declaration.biomeProfile,
      paths: context.paths.length > 0 ? [...context.paths] : ['.'],
      write: context.options.has('--write'),
    });
    context.out(describeBiomeProfileReport(report));
    return 0;
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
};
