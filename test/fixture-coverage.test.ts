import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseLcov } from '../scripts/coverage-floor.ts';
import {
  completeCoveragePhase,
  mergedCoverageReports,
} from '../scripts/coverage-test-report.ts';
import { fixtureCoverage, prepareFixtureCoverage } from '../scripts/fixture-coverage.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

async function child(skip = false) {
  const sourceRoot = await temp('devkit-covered-fixture-source-');
  const phaseDirectory = await temp('devkit-covered-fixture-phase-');
  const file = 'one.fixture.ts';
  await writeFile(
    path.join(sourceRoot, 'value.ts'),
    'export function value() { return 41 + 1; }\n',
  );
  await writeFile(
    path.join(sourceRoot, file),
    [
      "import { expect, test } from 'bun:test';",
      "import { value } from './value';",
      "test('real fixture control', () => expect(value()).toBe(42));",
      ...(skip ? ["test.skip('unavailable fixture control', () => {});"] : []),
    ].join('\n'),
  );
  const coverage = await prepareFixtureCoverage({ phaseDirectory, sourceRoot, file });
  const result = await runProcess(
    [process.execPath, 'test', ...coverage.args, `./${file}`],
    sourceRoot,
  );
  expect(result.exitCode).toBe(0);
  return { sourceRoot, phaseDirectory, file, coverage };
}

test('actual child lines join the phase without counting its JUnit a second time', async () => {
  const setup = await child();
  await setup.coverage.complete(0);
  const lcov = await fixtureCoverage(setup.phaseDirectory, setup.sourceRoot);
  const rawParent =
    '<testsuites tests="1" assertions="1" failures="0" skipped="0">\n  <testsuite file="parent.test.ts" time="0"><testcase name="wrapper" /></testsuite>\n</testsuites>';
  const parent = completeCoveragePhase(
    'SF:parent.ts\nDA:1,1\nend_of_record\n',
    rawParent,
  );
  parent.lcov += `\n${lcov}`;
  const merged = mergedCoverageReports([parent], 1);
  expect(merged.tests).toBe(1);
  expect(merged.files.map((file) => file.file)).toEqual(['parent.test.ts']);
  expect(parseLcov(merged.lcov).get('value.ts')?.hit).toBeGreaterThan(0);
  expect(await fixtureCoverage(await temp('devkit-no-children-'), setup.sourceRoot)).toBe(
    '',
  );
});

test('failed or uncompleted children cannot contribute even with real reports', async () => {
  const setup = await child();
  await expect(setup.coverage.complete(1)).rejects.toThrow('child failed');
  await expect(fixtureCoverage(setup.phaseDirectory, setup.sourceRoot)).rejects.toThrow();
});

test('an instrumented failing child keeps its exact diagnostic and cannot publish completion', async () => {
  const sourceRoot = await temp('devkit-covered-failure-source-');
  const phaseDirectory = await temp('devkit-covered-failure-phase-');
  await writeFile(path.join(sourceRoot, 'value.ts'), 'export const value = 42;');
  await writeFile(
    path.join(sourceRoot, 'failure.fixture.ts'),
    "import { test } from 'bun:test'; import { value } from './value'; test('failure control', () => { throw new Error('exact child refusal ' + value); });",
  );
  const helper = path.join(import.meta.dir, 'fixtures/covered-fixture.ts');
  await writeFile(
    path.join(sourceRoot, 'run.ts'),
    `import { runCoveredFixture } from ${JSON.stringify(helper)}; console.log(JSON.stringify(await runCoveredFixture('failure.fixture.ts', process.cwd())));`,
  );
  const wrapper = await runProcess([process.execPath, 'run.ts'], sourceRoot, {
    environmentWith: { DEVKIT_TEST_COVERAGE_DIR: phaseDirectory },
  });
  expect(wrapper.exitCode).toBe(0);
  const result = JSON.parse(wrapper.stdout);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('exact child refusal 42');
  const entries = await readdir(path.join(phaseDirectory, 'fixture-children'));
  expect(entries).toHaveLength(1);
  expect(
    await Bun.file(
      path.join(phaseDirectory, 'fixture-children', entries[0] ?? '', 'completed.json'),
    ).exists(),
  ).toBe(false);
  await expect(fixtureCoverage(phaseDirectory, sourceRoot)).rejects.toThrow();
});

test('a green child with skipped controls is not complete fixture evidence', async () => {
  const setup = await child(true);
  await expect(setup.coverage.complete(0)).rejects.toThrow('complete expected test file');
});

test('an unnamed skipped case is still a skipped control by its verified numeric count', async () => {
  const setup = await child(true);
  const file = path.join(setup.coverage.directory, 'results.xml');
  const raw = await readFile(file, 'utf8');
  await writeFile(file, raw.replace('name="unavailable fixture control"', 'name=""'));
  await expect(setup.coverage.complete(0)).rejects.toThrow('complete expected test file');
});

test('completion belongs to exactly its launched child and source root', async () => {
  const setup = await child();
  await setup.coverage.complete(0);
  const receipt = path.join(setup.coverage.directory, 'completed.json');
  const raw = JSON.parse(await readFile(receipt, 'utf8'));
  await writeFile(
    receipt,
    JSON.stringify({ ...raw, id: '12345678-1234-4234-8234-123456789abc' }),
  );
  await expect(fixtureCoverage(setup.phaseDirectory, setup.sourceRoot)).rejects.toThrow(
    'identity differs',
  );
  await writeFile(receipt, JSON.stringify(raw));
  await expect(
    fixtureCoverage(setup.phaseDirectory, await temp('devkit-foreign-source-')),
  ).rejects.toThrow('identity differs');
  await writeFile(receipt, JSON.stringify({ ...raw, tests: raw.tests + 1 }));
  await expect(fixtureCoverage(setup.phaseDirectory, setup.sourceRoot)).rejects.toThrow(
    'result differs',
  );
});

test('truncated LCOV and a foreign or escaping source are refused', async () => {
  const setup = await child();
  const file = path.join(setup.coverage.directory, 'lcov.info');
  const original = await readFile(file, 'utf8');
  await writeFile(file, original.replaceAll('end_of_record', ''));
  await expect(setup.coverage.complete(0)).rejects.toThrow('incomplete');
  await writeFile(file, original.replace(/^SF:.+$/gm, 'SF:../outside.ts'));
  await expect(setup.coverage.complete(0)).rejects.toThrow('escapes');
  await writeFile(file, original.replace(/^SF:.+$/gm, 'SF:absent.ts'));
  await expect(setup.coverage.complete(0)).rejects.toThrow();
});

test('linked reports and linked author sources never become fixture coverage', async () => {
  const setup = await child();
  const report = path.join(setup.coverage.directory, 'lcov.info');
  await rename(report, `${report}.real`);
  await symlink(`${report}.real`, report);
  await expect(setup.coverage.complete(0)).rejects.toThrow();
  await rename(
    path.join(setup.sourceRoot, setup.file),
    path.join(setup.sourceRoot, 'original.ts'),
  );
  await symlink('original.ts', path.join(setup.sourceRoot, setup.file));
  await expect(prepareFixtureCoverage(setup)).rejects.toThrow('physical author file');
});

test('a configured phase must be a physical owned directory and an expected fixture', async () => {
  const sourceRoot = await temp('devkit-coverage-config-source-');
  const phaseDirectory = await temp('devkit-coverage-config-phase-');
  await writeFile(path.join(sourceRoot, 'control.ts'), 'export const control = true;');
  const linked = path.join(sourceRoot, 'linked-phase');
  await symlink(phaseDirectory, linked);
  await expect(
    prepareFixtureCoverage({ sourceRoot, phaseDirectory: linked, file: 'control.ts' }),
  ).rejects.toThrow('physically owned');
  await expect(
    prepareFixtureCoverage({ sourceRoot, phaseDirectory, file: '../control.ts' }),
  ).rejects.toThrow('escapes');
  await mkdir(path.join(phaseDirectory, 'fixture-children'));
  await mkdir(path.join(phaseDirectory, 'fixture-children/unknown'));
  await expect(fixtureCoverage(phaseDirectory, sourceRoot)).rejects.toThrow(
    'unknown child',
  );
});
