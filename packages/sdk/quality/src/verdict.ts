import path from 'node:path';
import packageMetadata from '../../package.json' with { type: 'json' };
import { lstatOrNull } from '../../src/fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { resolveReleaseProjectModule } from '../../src/release-project-modules.ts';
import type { CheckMemory } from './check-memory.ts';
import { findLocaleKeyFindings } from './locale-key-parity.ts';
import { readPassport } from './passport.ts';
import { validatePassportDependencyPins } from './passport-dependencies.ts';
import { validatePassportDependencyTarballs } from './passport-dependency-tarballs.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import {
  inspectMaterialisedPolicy,
  materialisedPolicyDirectory,
} from './policy-config.ts';
import { deferredRules, policyFromDeclaration } from './policy-declaration.ts';
import { findProgramBuildScripts } from './program-build-scripts.ts';
import { listRepositoryFiles } from './repository-files.ts';
import { findDiffWeakeningFindings } from './semantic-diff-weakening.ts';
import { rememberedFindings } from './semantic-memory.ts';
import {
  collectSourceFiles,
  findCalendarVersionZoneFindings,
  findSemanticFindings,
  type SemanticFinding,
} from './semantic-policy.ts';
import { strictSignalPrefixesJudgingNothing } from './semantic-strict-signals.ts';
import { findWorkspaceModuleFindings } from './semantic-workspace-findings.ts';
import { findSwiftFindings } from './swift-policy.ts';

/** What one check of the tree found; nothing of it is written anywhere. */
export interface QualityVerdict {
  scanRoots: string[];
  scannedFiles: number;
  blockingFindings: SemanticFinding[];
  reviewOnlyFindings: SemanticFinding[];
  /** Lines a rule could not judge, said as a count beside the findings and never as one of them. */
  uncheckedFindings: SemanticFinding[];
  /** Rules this repository declared it defers, so a green verdict says what it excluded. */
  deferredRules: string[];
}

const SCAN_DECLARATION_EXAMPLE = '{ "rules": { "scan": { "roots": ["src"] } } }';

/**
 * Refuse a verdict about a policy this suite did not produce.
 *
 * The rules a project parametrises by its boundaries are materialised into it once and read from
 * there by Biome, so the copy on disk and the suite that produced it are two facts. The refusal
 * names the command rather than the condition.
 */
async function assertPolicyIsThisSuite(
  root: string,
  declared: NonNullable<Awaited<ReturnType<typeof readPassport>>>,
): Promise<void> {
  const declaration = policyFromDeclaration(declared);
  if (declaration === null) return;
  const directory = materialisedPolicyDirectory(path.join(root, 'biome.json'));
  const stale = inspectMaterialisedPolicy({
    declaration,
    pluginDirectory: path.resolve(root, directory),
  }).map((problem) => ('plugin' in problem ? problem.plugin : problem.kind));
  if (stale.length === 0) return;
  throw new Error(
    `Materialised policy in ${directory} is not what ${DEVKIT_PACKAGE_NAME}/quality ${packageMetadata.version} produces from ${PASSPORT_FILE}: ${stale.join(', ')}. ` +
      'The linter is running rules from another suite, so a verdict would grade a policy nobody installed. ' +
      `Run: devkit quality plugins ${directory}`,
  );
}

/**
 * The diff weakening warnings, which are for review and never decide a verdict: a detector that
 * cannot finish (Git refused a listing, a query overran its deadline or budget) says so as one
 * `diff-weakening-not-inspected` warning carrying the reason, and the check goes on.
 */
async function diffWeakeningOrBoundary(root: string): Promise<SemanticFinding[]> {
  try {
    return await findDiffWeakeningFindings({ root });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [
      {
        rule: 'diff-weakening-not-inspected',
        severity: 'warning',
        file: root,
        line: 1,
        snippet: reason,
        detail: `The diff weakening detector stopped, so nothing in the diff was inspected for test or filter weakening: ${reason}`,
      },
    ];
  }
}

/**
 * Grade the tree as it is: the declared policy is the one this suite produces, and the sources the
 * repository declared for scanning carry no blocking finding.
 *
 * With a memory the files that said nothing before are not read again, and the rules that judge a module by the
 * others answer from it while no file is another.
 */
export async function evaluateQuality(input: {
  root: string;
  memory?: CheckMemory | null;
}): Promise<QualityVerdict> {
  const root = path.resolve(input.root);
  const declared = await readPassport(root);
  const roots = declared?.rules?.scan?.roots;
  if (declared === null || roots === undefined) {
    throw new Error(
      `${PASSPORT_FILE} in ${root} does not declare what to scan. Add ${SCAN_DECLARATION_EXAMPLE}, listing the directories with source.`,
    );
  }
  await assertPolicyIsThisSuite(root, declared);
  const dependencyPinViolations = await validatePassportDependencyPins(
    root,
    declared.rules,
  );
  if (dependencyPinViolations.length > 0) {
    throw new Error(
      `${PASSPORT_FILE} rules.dependencies.pin validation failed: ${dependencyPinViolations
        .map((violation) => violation.message)
        .join('; ')}`,
    );
  }
  const dependencyTarballViolations = await validatePassportDependencyTarballs(
    root,
    declared.rules,
  );
  if (dependencyTarballViolations.length > 0) {
    throw new Error(
      `${PASSPORT_FILE} rules.dependencies.tarballs validation failed: ${dependencyTarballViolations
        .map((violation) => violation.message)
        .join('; ')}`,
    );
  }
  const files = (
    await collectSourceFiles(
      roots.map((scanRoot) => path.resolve(root, scanRoot)),
      { policySources: true },
    )
  ).sort();
  const strictSignals = declared.rules?.strictSignals;
  if (strictSignals !== undefined) {
    const idle = strictSignalPrefixesJudgingNothing({
      root,
      files,
      profile: strictSignals,
    });
    if (idle.length > 0)
      throw new Error(
        `${PASSPORT_FILE} rules.strictSignals names prefixes that judge no non-test source under rules.scan.roots: ${idle.join(', ')}. ` +
          'A prefix that matches nothing leaves its rule switched on and silent; correct the path or remove it.',
      );
  }
  const declaration = policyFromDeclaration(declared);
  const scannedSet = new Set(files);
  const extraReleaseRoots: string[] = [];
  for (const relDir of ['scripts/release', 'scripts/releases']) {
    const dir = path.join(root, relDir);
    if ((await lstatOrNull(dir))?.isDirectory()) extraReleaseRoots.push(dir);
  }
  const extraReleaseSet = new Set<string>();
  if (extraReleaseRoots.length > 0) {
    for (const file of await collectSourceFiles(extraReleaseRoots, {
      policySources: true,
    })) {
      if (!scannedSet.has(file)) extraReleaseSet.add(file);
    }
  }
  const resolvedReleaseModule = await resolveReleaseProjectModule(root);
  if (resolvedReleaseModule.status === 'found') {
    const modulePath = path.join(root, resolvedReleaseModule.module);
    if (!scannedSet.has(modulePath)) extraReleaseSet.add(modulePath);
  }
  const extraReleaseFiles = [...extraReleaseSet].sort();
  const repositoryFiles = await listRepositoryFiles(root);
  const semanticFindings = [
    ...(input.memory
      ? await rememberedFindings(input.memory, { root, files, strictSignals })
      : [
          ...findSemanticFindings(files, { root, strictSignals }),
          ...(await findWorkspaceModuleFindings({ root, files })),
        ]),
    ...(declared.rules?.i18n === undefined
      ? []
      : findLocaleKeyFindings(root, declared.rules.i18n).map(
          (finding): SemanticFinding => ({
            rule: 'locale-key-parity',
            severity: 'error',
            ...finding,
          }),
        )),
    ...findCalendarVersionZoneFindings(extraReleaseFiles),
    ...(await findProgramBuildScripts(root, repositoryFiles)),
    ...(await findSwiftFindings(root, repositoryFiles)),
  ];
  const diffFindings = await diffWeakeningOrBoundary(root);
  const findings = [...semanticFindings, ...diffFindings]
    .filter((finding) => declaration?.deferred[finding.rule] === undefined)
    .map((finding) => ({
      ...finding,
      file: path.relative(root, finding.file).replaceAll('\\', '/') || '.',
    }));
  return {
    scanRoots: [...roots],
    scannedFiles: files.length,
    blockingFindings: findings.filter((finding) => finding.severity === 'error'),
    reviewOnlyFindings: findings.filter((finding) => finding.severity === 'warning'),
    uncheckedFindings: findings.filter((finding) => finding.severity === 'unchecked'),
    deferredRules: declaration === null ? [] : deferredRules(declaration),
  };
}
