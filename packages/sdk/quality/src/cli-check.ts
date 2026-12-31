import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { recordQualityWitness } from '../../src/accountability/gate-witness.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { runBiome } from './biome-check.ts';
import { checkArgumentRefusal } from './check-arguments.ts';
import { CheckMemory } from './check-memory.ts';
import { runBacklog } from './cli-backlog.ts';
import { DOCUMENT_STEPS } from './cli-check-documents.ts';
import { policyStanding, UNDECLARED_POLICY } from './cli-check-policy.ts';
import {
  checkChangelogFiles,
  checkDeclaredSource,
  checkSemantics,
  checkTypeScriptCoverage,
} from './cli-check-source.ts';
import {
  type CliCommand,
  type CliContext,
  CliExit,
  describeFailure,
  refuse,
} from './cli-context.ts';
import { runDocBlocks } from './cli-doc-blocks.ts';
import { runDocViews } from './cli-doc-views.ts';
import { runEvidence } from './cli-evidence.ts';
import { runImports } from './cli-imports.ts';
import { prepareOwnerLeaksCheck } from './cli-owner-leaks.ts';
import { runPolicy } from './cli-policy.ts';
import { sayProseScripts } from './cli-prose-scripts.ts';
import { remembering } from './cli-remembering.ts';
import { runWorkspaceVersions } from './cli-workspace-versions.ts';
import {
  formatDocumentMediaFinding,
  inspectDocumentMedia,
} from './document-media-files.ts';
import {
  describeEarlierDocuments,
  formatDocumentStatusFinding,
  inspectDocumentStatuses,
} from './document-status.ts';
import { readPassport } from './passport.ts';
import { formatPairedReposReminder } from './passport-content.ts';
import { declaredRepositoryRole } from './passport-members.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { policyFromDeclaration } from './policy-declaration.ts';
import { describeHint, descriptionHint } from './project-about.ts';
import { inspectProseScripts } from './prose-scripts.ts';
import { shouldCheckWorkspaceVersions } from './workspace-versions.ts';

interface Step {
  name: string;
  run(context: CliContext): Promise<number>;
}

/** A command run as one step of the check: its own refusal is its code, and its lines are the step's. */
async function asStep(
  command: CliCommand,
  context: CliContext,
  overrides: Pick<CliContext, 'paths'> & { options?: ReadonlyMap<string, string> },
): Promise<number> {
  try {
    return await command({
      ...context,
      paths: overrides.paths,
      options: overrides.options ?? new Map(),
    });
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  }
}

/**
 * A passing check inside the gate run of this very directory leaves its witness there, which is how
 * `verifySelf` learns that Quality ran, where and by which passport. Outside a run nothing is written.
 * A witness that could not be written leaves the check's own verdict alone and says so, because the
 * gate would otherwise record "not witnessed" without a word about why.
 */
async function witnessGateRun(context: CliContext): Promise<number> {
  try {
    await recordQualityWitness({
      cwd: context.cwd,
      version: devkitVersion(),
      passportText: await readFile(path.join(context.cwd, PASSPORT_FILE), 'utf8'),
    });
  } catch (error) {
    context.err(
      `quality passed, but its witness for the gate run was not written: ${describeFailure(error)}`,
    );
  }
  return 0;
}

/** The numbers of the documents: each is one DevKit gave, and stands in one file. */
/**
 * `check`: everything this suite judges about a tree, in one command, on the spot.
 *
 * What runs is declared by the repository's passport and not by a script that was copied into it:
 * the shared policy and Biome, which it takes or declines with a reason, the semantic scan of the roots it declares, that
 * every TypeScript file under them is in a `tsconfig.json`, the import boundary over
 * those roots, the evidence contract over the documentation roots, the backlog when it declares
 * backlog roots, and every tracked `CHANGELOG.md` by the release engine's own reader. Nothing is written — a stored verdict goes stale with every edit and changes in
 * half of a project's commits.
 */
export const runCheck: CliCommand = async (context) => {
  const argumentRefusal = checkArgumentRefusal(context);
  if (argumentRefusal) return refuse(context, argumentRefusal, 2);
  let declared: Awaited<ReturnType<typeof readPassport>>;
  try {
    declared = await readPassport(context.cwd);
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  const scan = declared?.rules?.scan;
  if (declared === null || scan === undefined) {
    return refuse(
      context,
      `.passport.json in ${context.cwd} does not declare what to scan. Add { "rules": { "scan": { "roots": ["src"] } } }, listing the directories with source.`,
      1,
    );
  }
  const { roots } = scan;
  const memory =
    context.environment === undefined || context.options.has('--fresh')
      ? null
      : await CheckMemory.open({
          root: context.cwd,
          repository: declared.identity.repositoryId,
          environment: context.environment,
        });
  const steps: Step[] = [];
  const skipped: string[] = [];
  let standing: ReturnType<typeof policyStanding>;
  try {
    standing = policyStanding(declared);
  } catch (error) {
    return refuse(context, describeFailure(error), 1);
  }
  if (standing.status === 'declared')
    steps.push({
      name: 'policy',
      run: (inner) => asStep(runPolicy, inner, { paths: [] }),
    });
  else if (standing.status === 'declined')
    skipped.push(`policy — rules.noBiomeProfile: ${standing.reason}`);
  else
    steps.push({
      name: 'policy',
      run: async (inner) => {
        inner.err(UNDECLARED_POLICY);
        return 1;
      },
    });
  if (standing.status === 'declared' || existsSync(path.join(context.cwd, 'biome.json')))
    steps.push({ name: 'biome', run: (inner) => runBiome(inner, memory) });
  else skipped.push('biome — there is no biome.json');
  steps.push({
    name: 'declared source',
    run: (inner) => checkDeclaredSource(inner, scan),
  });

  steps.push({
    name: 'semantic scan',
    run: (inner) => checkSemantics(inner, memory),
  });

  steps.push({
    name: 'typescript coverage',
    run: (inner) =>
      remembering(inner, memory, 'typescript-coverage', (asked) =>
        checkTypeScriptCoverage(asked, roots),
      ),
  });

  steps.push({
    name: 'import boundary',
    run: (inner) =>
      remembering(inner, memory, 'import-boundary', (asked) =>
        asStep(runImports, asked, { paths: [...roots] }),
      ),
  });
  const policyDeclaration = policyFromDeclaration(declared);
  const effectivePolicy = declaredRepositoryPolicy(declared);
  const ownerLeaksOutcome = await prepareOwnerLeaksCheck({
    context,
    declared,
    roots,
    effectivePolicy,
    ownerHomePathDeferred: policyDeclaration?.deferred['owner-home-path'] !== undefined,
  });
  if (ownerLeaksOutcome.kind === 'refuse') {
    return refuse(context, ownerLeaksOutcome.message, ownerLeaksOutcome.code);
  }
  if (ownerLeaksOutcome.kind === 'step') {
    steps.push(ownerLeaksOutcome.step);
  } else {
    skipped.push(ownerLeaksOutcome.reason);
  }
  const proseScripts = declared.rules?.proseScripts;
  if (proseScripts === undefined)
    skipped.push('prose scripts — rules.proseScripts is not declared');
  else
    steps.push({
      name: 'prose scripts',
      run: async (inner) => {
        try {
          return sayProseScripts(
            inner,
            await inspectProseScripts({ root: inner.cwd, scripts: proseScripts }),
          );
        } catch (error) {
          inner.err(describeFailure(error));
          return 1;
        }
      },
    });
  if (await shouldCheckWorkspaceVersions(context.cwd, declared))
    steps.push({
      name: 'workspace versions',
      run: (inner) => asStep(runWorkspaceVersions, inner, { paths: [] }),
    });
  else skipped.push('workspace versions — the repository has no workspace packages');
  if (declared.layout?.backlogRoots === undefined)
    skipped.push('backlog — layout.backlogRoots is not declared');
  else
    steps.push({
      name: 'backlog',
      run: (inner) => asStep(runBacklog, inner, { paths: [] }),
    });
  steps.push({
    name: 'evidence',
    run: (inner) => asStep(runEvidence, inner, { paths: [] }),
  });
  steps.push({
    name: 'document blocks',
    run: (inner) => asStep(runDocBlocks, inner, { paths: [] }),
  });
  steps.push({
    name: 'document media',
    run: async (inner) => {
      try {
        const report = await inspectDocumentMedia({ root: inner.cwd });
        if (report.findings.length > 0) {
          for (const finding of report.findings) {
            inner.err(formatDocumentMediaFinding(finding));
          }
          inner.err(
            `❌ document media: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
          );
          return 1;
        }
        inner.out(
          report.checkedFiles === 0
            ? '✅ document media: no markdown files found'
            : `✅ document media: ${report.checkedFiles} file(s) verified`,
        );
        return 0;
      } catch (error) {
        inner.err(describeFailure(error));
        return 1;
      }
    },
  });
  steps.push({
    name: 'document status',
    run: async (inner) => {
      try {
        const report = await inspectDocumentStatuses({ root: inner.cwd });
        for (const finding of report.findings)
          inner.err(formatDocumentStatusFinding(finding));
        if (report.findings.length > 0) return 1;
        const earlier = describeEarlierDocuments(report);
        inner.out(
          `✅ document status: ${report.documents.length} document(s) say how they stand${earlier === null ? '' : `; ${earlier}`}`,
        );
        return 0;
      } catch (error) {
        inner.err(describeFailure(error));
        return 1;
      }
    },
  });
  steps.push(...DOCUMENT_STEPS);
  if (declared.rules?.documentBlocks?.views === undefined)
    skipped.push('document views — rules.documentBlocks.views is not declared');
  else
    steps.push({
      name: 'document views',
      run: (inner) => asStep(runDocViews, inner, { paths: [] }),
    });
  steps.push({
    name: 'changelog',
    run: checkChangelogFiles,
  });

  const progress = await openRunProgress({
    kind: 'quality',
    label: 'quality-check',
    project: declared.identity.project ?? declared.identity.repositoryId,
    cwd: context.cwd,
    steps: steps.map((step, index) => ({ name: step.name, wave: index + 1 })),
    ...(context.environment ? { environment: context.environment } : {}),
    report: (line) => context.err(line),
  });
  const failed: string[] = [];
  let threw = false;
  try {
    for (const step of steps) {
      context.out(`→ ${step.name}`);
      await progress.startStep(step.name);
      let code = 1;
      try {
        code = await step.run(context);
      } catch (error) {
        await progress.finishStep(step.name, 'failed');
        throw error;
      }
      await progress.finishStep(step.name, code === 0 ? 'passed' : 'failed');
      if (code !== 0) failed.push(step.name);
    }
  } catch (error) {
    threw = true;
    await progress.finish('failed', failed[0] ?? null);
    throw error;
  } finally {
    if (!threw) {
      await progress.finish(failed.length === 0 ? 'passed' : 'failed', failed[0] ?? null);
    }
  }
  const pairedReminder =
    declared.layout?.backlogRoots === undefined
      ? formatPairedReposReminder(declared.pairedRepos ?? [])
      : null;
  if (pairedReminder !== null) {
    context.out(`ℹ️  ${pairedReminder}`);
  }
  if (declared.about === undefined && declaredRepositoryRole(declared) === 'source')
    context.out(`ℹ️  ${describeHint(await descriptionHint(context.cwd))}`);
  for (const line of skipped) context.out(`   skipped: ${line}`);
  context.onStepOutput?.({
    passed: steps.length - failed.length,
    failed: failed.length,
    skipped: skipped.length,
    total: steps.length,
  });
  if (failed.length === 0) {
    context.out(`✅ quality: ${steps.map((step) => step.name).join(', ')}`);
    return witnessGateRun(context);
  }
  context.err(`❌ quality: ${failed.join(', ')} failed`);
  return 1;
};
