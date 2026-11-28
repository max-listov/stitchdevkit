import { prepareFixtureCoverage } from '../../scripts/fixture-coverage.ts';
import { runProcess } from './run-process.ts';

/** Keep real provider controls isolated and retain their actual instrumented source lines. */
export async function runCoveredFixture(
  file: string,
  cwd: string,
  options?: Parameters<typeof runProcess>[2],
) {
  const coverage = Bun.env.DEVKIT_TEST_COVERAGE_DIR;
  const own = coverage
    ? await prepareFixtureCoverage({ phaseDirectory: coverage, sourceRoot: cwd, file })
    : null;
  const result = await runProcess(
    [process.execPath, 'test', ...(own?.args ?? []), `./${file}`],
    cwd,
    options,
  );
  if (own && result.exitCode === 0) await own.complete(result.exitCode);
  return result;
}
