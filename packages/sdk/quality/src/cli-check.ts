import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { recordQualityWitness } from '../../src/accountability/gate-witness.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { checkChangelogs } from './changelog-check.ts';
import { checkArgumentRefusal } from './check-arguments.ts';
import { runBacklog } from './cli-backlog.ts';
import {
  type CliCommand,
  type CliContext,
  CliExit,
  describeFailure,
  refuse,
} from './cli-context.ts';
import { runDocBlocks } from './cli-doc-blocks.ts';
import { englishTextPlaces, sayEnglishText } from './cli-english-text.ts';
import { runEvidence } from './cli-evidence.ts';
import { runImports } from './cli-imports.ts';
import {
  resolveOwnerLeakScanRoots,
  resolvePrivateNamesOption,
} from './cli-owner-leaks.ts';
import { runPolicy } from './cli-policy.ts';
import { printFindings } from './cli-scan.ts';
import { runWorkspaceVersions } from './cli-workspace-versions.ts';
import { ENGLISH_TEXT_RULE, inspectEnglishText } from './english-text.ts';
import { inspectOwnerLeaks } from './owner-leaks.ts';
import { readPassport } from './passport.ts';
import { formatPairedReposReminder } from './passport-content.ts';
import { declaredRepositoryPolicy } from './passport-policy.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { policyFromDeclaration } from './policy-declaration.ts';
import { inspectTypeScriptCoverage } from './typescript-coverage.ts';
import { evaluateQuality } from './verdict.ts';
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

/** The Biome the project installed, which is the one its configuration and plugins were written for. */
function projectBiome(root: string): string | null {
  const installed = path.join(root, 'node_modules/.bin/biome');
  return existsSync(installed) ? installed : null;
}

/** Ten minutes: the check lints the whole tree. */
const BIOME_CHECK_TIMEOUT_MS = 600_000;
/** One diagnostic per violation; 64 MiB covers a tree that opens tens of thousands. */
const BIOME_CHECK_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

async function runBiome(context: CliContext): Promise<number> {
  const biome = projectBiome(context.cwd);
  if (biome === null) {
    context.err(
      'Biome is not installed in this project (node_modules/.bin/biome): install @biomejs/biome, which the shared policy runs on',
    );
    return 1;
  }
  /* Biome speaks its own diagnostics; the check relays them and takes only the verdict from the exit code. */
  const result = await runNativeCommand({
    executable: biome,
    args: ['check', '--error-on-warnings'],
    cwd: context.cwd,
    envPolicy: 'ambient',
    descendants: 'terminate-after-leader',
    timeoutMs: BIOME_CHECK_TIMEOUT_MS,
    capture: true,
    maxOutputBytes: BIOME_CHECK_MAX_OUTPUT_BYTES,
  }).catch((error: unknown) => {
    if (error instanceof NativeCommandError) return error;
    throw error;
  });
  if (result instanceof NativeCommandError) {
    context.err(`Biome did not complete: ${result.message}`);
    return 1;
  }
  const code = result.exitCode ?? 1;
  if (code !== 0) {
    const text = new TextDecoder();
    for (const line of `${text.decode(result.stdout)}${text.decode(result.stderr)}`
      .trimEnd()
      .split('\n'))
      context.err(line);
  }
  return code;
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

/**
 * `check`: everything this suite judges about a tree, in one command, on the spot.
 *
 * What runs is declared by the repository's passport and not by a script that was copied into it:
 * the shared policy when it declares one, Biome, the semantic scan of the roots it declares, that
 * every TypeScript file under them is typechecked by a `tsconfig.json`, the import boundary over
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
  const roots = declared?.rules?.scan?.roots;
  if (declared === null || roots === undefined) {
    return refuse(
      context,
      `.passport.json in ${context.cwd} does not declare what to scan. Add { "rules": { "scan": { "roots": ["src"] } } }, listing the directories with source.`,
      1,
    );
  }
  const steps: Step[] = [];
  if (policyFromDeclaration(declared) !== null)
    steps.push({
      name: 'policy',
      run: (inner) => asStep(runPolicy, inner, { paths: [] }),
    });
  if (existsSync(path.join(context.cwd, 'biome.json')))
    steps.push({ name: 'biome', run: runBiome });
  steps.push({
    name: 'semantic scan',
    run: async (inner) => {
      let verdict: Awaited<ReturnType<typeof evaluateQuality>>;
      try {
        verdict = await evaluateQuality({ root: inner.cwd });
      } catch (error) {
        inner.err(describeFailure(error));
        return 1;
      }
      printFindings(
        inner,
        verdict.reviewOnlyFindings,
        verdict.blockingFindings,
        verdict.uncheckedFindings,
      );
      if (verdict.deferredRules.length > 0)
        inner.out(`   deferred by declaration: ${verdict.deferredRules.join(', ')}`);
      if (verdict.blockingFindings.length === 0) {
        inner.out(
          `✅ semantic scan: no blocking findings (${verdict.scannedFiles} files)`,
        );
        return 0;
      }
      return 1;
    },
  });
  steps.push({
    name: 'typescript coverage',
    run: async (inner) => {
      let coverage: Awaited<ReturnType<typeof inspectTypeScriptCoverage>>;
      try {
        coverage = await inspectTypeScriptCoverage(inner.cwd, roots);
      } catch (error) {
        inner.err(describeFailure(error));
        return 1;
      }
      for (const finding of coverage.findings) inner.err(finding);
      if (coverage.findings.length > 0) return 1;
      inner.out(
        `✅ typescript coverage: ${coverage.files} file(s) typechecked by ${coverage.configs.length} tsconfig.json`,
      );
      return 0;
    },
  });
  steps.push({
    name: 'import boundary',
    run: (inner) => asStep(runImports, inner, { paths: [...roots] }),
  });
  const policyDeclaration = policyFromDeclaration(declared);
  const effectivePolicy = declaredRepositoryPolicy(declared);
  let privateNamesFile: string | undefined;
  try {
    privateNamesFile = resolvePrivateNamesOption(context);
  } catch (error) {
    return refuse(context, describeFailure(error), 2);
  }
  const ownerHomePathEnabled =
    effectivePolicy !== 'own-private' &&
    policyDeclaration?.deferred['owner-home-path'] === undefined;
  if (ownerHomePathEnabled || privateNamesFile !== undefined) {
    const ownerLeakRoots = resolveOwnerLeakScanRoots(context.cwd, declared, roots);
    steps.push({
      name: 'owner leaks',
      run: async (inner) => {
        try {
          const report = await inspectOwnerLeaks({
            root: inner.cwd,
            scanRoots: ownerLeakRoots,
            checkOwnerHomePath: ownerHomePathEnabled,
            ...(privateNamesFile === undefined ? {} : { privateNamesFile }),
          });
          if (report.status === 'clean') {
            const parts = [
              ...(report.ownerHomePathEnabled ? ['owner-home-path'] : []),
              ...(privateNamesFile !== undefined
                ? [`${report.privatePatternCount} private pattern(s)`]
                : []),
            ];
            inner.out(
              `✅ owner leaks: ${report.checkedFiles} file(s) clean (${parts.join(', ')})`,
            );
            return 0;
          }
          for (const finding of report.findings) {
            inner.err(
              `  ${finding.file}:${finding.line}  ${finding.kind} (${finding.match})`,
            );
          }
          inner.err(
            `❌ owner leaks: ${report.findings.length} finding(s) across ${report.checkedFiles} file(s)`,
          );
          return 1;
        } catch (error) {
          inner.err(describeFailure(error));
          return 1;
        }
      },
    });
  }
  if (
    effectivePolicy === 'public-source' &&
    policyDeclaration?.deferred[ENGLISH_TEXT_RULE] === undefined
  )
    steps.push({
      name: 'english text',
      run: async (inner) => {
        try {
          return sayEnglishText(
            inner,
            await inspectEnglishText({
              root: inner.cwd,
              allow: englishTextPlaces(declared),
            }),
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
  if (declared.layout?.backlogRoots !== undefined)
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
    name: 'changelog',
    run: async (inner) => {
      let checked: Awaited<ReturnType<typeof checkChangelogs>>;
      try {
        checked = await checkChangelogs(inner.cwd);
      } catch (error) {
        inner.err(describeFailure(error));
        return 1;
      }
      for (const finding of checked.findings)
        inner.err(`${finding.file}:${finding.line}: ${finding.message}`);
      if (checked.findings.length > 0) return 1;
      inner.out(
        `✅ changelog: ${checked.files} file(s) read as the release engine reads them`,
      );
      return 0;
    },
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
  if (failed.length === 0) {
    context.out(`✅ quality: ${steps.map((step) => step.name).join(', ')}`);
    return witnessGateRun(context);
  }
  context.err(`❌ quality: ${failed.join(', ')} failed`);
  return 1;
};
