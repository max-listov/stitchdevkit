import { checkChangelogs } from './changelog-check.ts';
import type { CheckMemory } from './check-memory.ts';
import { type CliContext, describeFailure } from './cli-context.ts';
import { printFindings } from './cli-scan.ts';
import { inspectTypeScriptCoverage } from './typescript-coverage.ts';
import type { QualityScan } from './undeclared-source.ts';
import { inspectUndeclaredSource } from './undeclared-source.ts';
import { evaluateQuality } from './verdict.ts';

/* The steps of `check` that read source: each prints what it found and answers with its code. */

/** Every folder with TypeScript is under a scan root or is left out with a reason. */
export async function checkDeclaredSource(
  inner: CliContext,
  scan: QualityScan,
): Promise<number> {
  let undeclared: Awaited<ReturnType<typeof inspectUndeclaredSource>>;
  try {
    undeclared = await inspectUndeclaredSource(inner.cwd, scan);
  } catch (error) {
    inner.err(describeFailure(error));
    return 1;
  }
  for (const finding of undeclared.findings) inner.err(finding);
  if (undeclared.findings.length > 0) return 1;
  const { single } = undeclared;
  inner.out(
    `✅ declared source: every folder with TypeScript is under rules.scan${single.length === 0 ? '' : `; single files beside them are not read: ${single.join(', ')}`}`,
  );
  return 0;
}

/** No blocking finding of the semantic rules; the ones for review are printed. */
export async function checkSemantics(
  inner: CliContext,
  memory: CheckMemory | null,
): Promise<number> {
  let verdict: Awaited<ReturnType<typeof evaluateQuality>>;
  try {
    verdict = await evaluateQuality({ root: inner.cwd, memory });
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
    inner.out(`✅ semantic scan: no blocking findings (${verdict.scannedFiles} files)`);
    return 0;
  }
  return 1;
}

/** Every TypeScript file under the scan roots is in a `tsconfig.json`, and which script reads its types. */
export async function checkTypeScriptCoverage(
  inner: CliContext,
  roots: readonly string[],
): Promise<number> {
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
    `✅ typescript coverage: ${coverage.files} file(s) are in ${coverage.configs.length} tsconfig.json; ${
      coverage.typeChecks.length > 0
        ? `types are checked by ${coverage.typeChecks.map((script) => `"${script}"`).join(', ')}, not here`
        : 'nothing checks their types: no script of package.json runs tsc'
    }`,
  );
  return 0;
}

/** Every tracked changelog, read by the release engine's own reader. */
export async function checkChangelogFiles(inner: CliContext): Promise<number> {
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
}
