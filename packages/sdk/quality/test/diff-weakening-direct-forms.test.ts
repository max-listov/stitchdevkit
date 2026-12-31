import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  requireProcessSync,
  runProcessSync,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { findDiffWeakeningFindings } from '../src/semantic-diff-weakening.ts';
import { evaluateQuality } from '../src/verdict.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

function git(root: string, ...args: string[]): string {
  return requireProcessSync(['git', ...args], root);
}

const PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'example/weakening' },
  rules: {
    noBiomeProfile: 'a fixture',
    scan: { roots: ['src'], outside: [{ path: 'test', reason: 'a fixture' }] },
  },
})}\n`;

async function committedRepo(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-diff-direct-');
  for (const [relative, content] of Object.entries({
    '.passport.json': PASSPORT,
    'src/index.ts': 'console.log(true);\n',
    ...files,
  })) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  await typecheckedBy(root, ['src/**/*.ts']);
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'quality-test@example.invalid');
  git(root, 'config', 'user.name', 'Quality Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  return root;
}

function plainTest(name: string): string {
  return `import { expect, test } from 'bun:test';\ntest('${name}', () => { expect(1).toBe(1); });\n`;
}

async function runCheck(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(['check'], {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the diff weakening detector sees the direct forms of weakening', () => {
  test('a skip, a deleted test, a test renamed out of the pattern, a modifier chosen at run time and test.failing each give one warning', async () => {
    const root = await committedRepo({
      'test/a.test.ts': plainTest('a'),
      'test/b.test.ts': plainTest('b'),
      'test/c.test.ts': plainTest('c'),
      'test/d.test.ts': plainTest('d'),
      'test/e.test.ts': plainTest('e'),
      'test/f.test.ts': plainTest('f'),
      'test/h.test.ts': `import { test } from 'bun:test';\ntest.skip('kept skip', () => {});\n`,
      'src/old.ts': 'export const old = 1;\n',
    });
    expect(await findDiffWeakeningFindings({ root })).toEqual([]);

    await writeFile(
      path.join(root, 'test/a.test.ts'),
      `import { expect, test } from 'bun:test';\ntest.skip('a', () => { expect(1).toBe(1); });\n`,
    );
    git(root, 'rm', '-q', 'test/b.test.ts');
    git(root, 'mv', 'test/c.test.ts', 'test/c.disabled.ts');
    await writeFile(
      path.join(root, 'test/d.test.ts'),
      [
        "import { expect, test } from 'bun:test';",
        'const maybe = process.env.CI ? test.skip : test;',
        "maybe('d', () => { expect(1).toBe(1); });",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'test/e.test.ts'),
      `import { expect, test } from 'bun:test';\ntest.failing('e', () => { expect(1).toBe(2); });\n`,
    );
    /* Negative controls: a staged rename inside the pattern, an unstaged move of a file with a skip, a deleted non-test module. */
    git(root, 'mv', 'test/f.test.ts', 'test/g.test.ts');
    await rename(path.join(root, 'test/h.test.ts'), path.join(root, 'test/i.test.ts'));
    await rm(path.join(root, 'src/old.ts'));

    const findings = await findDiffWeakeningFindings({ root });
    expect(
      findings.map((finding) => [
        finding.rule,
        path.relative(root, finding.file),
        finding.line,
      ]),
    ).toEqual([
      ['test-weakening-in-diff', 'test/a.test.ts', 2],
      ['test-weakening-in-diff', 'test/b.test.ts', 1],
      ['test-weakening-in-diff', 'test/c.disabled.ts', 1],
      ['test-weakening-in-diff', 'test/d.test.ts', 2],
      ['test-weakening-in-diff', 'test/e.test.ts', 2],
    ]);
    expect(findings[1]?.detail).toContain('deletes test file test/b.test.ts');
    expect(findings[2]?.detail).toContain(
      'renames test file test/c.test.ts to test/c.disabled.ts',
    );
    expect(findings[3]?.detail).toContain('reference to test.skip');
    expect(findings[4]?.detail).toContain('call test.failing()');

    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toEqual([]);
    expect(verdict.reviewOnlyFindings.map((finding) => finding.file)).toEqual([
      'test/a.test.ts',
      'test/b.test.ts',
      'test/c.disabled.ts',
      'test/d.test.ts',
      'test/e.test.ts',
    ]);
  });

  /*
   * A file that did not exist weakened nothing: a consumer's new specs that skip where the run
   * lacks the browser they need were named «0 → 2» on every gate. Its unconditional forms are
   * named as before, and the same conditional skip added to an existing test file still is.
   */
  test('a new file is not named for a skip that decides at run time, and is for one that skips always', async () => {
    const root = await committedRepo({ 'test/old.test.ts': plainTest('old') });
    await writeFile(
      path.join(root, 'test/phone.spec.ts'),
      [
        "import { test } from '@playwright/test';",
        "test.skip(phoneStandMissing(), 'needs the carrier simulator');",
        'test.beforeEach(({ browserName, isMobile }) => {',
        "  test.skip(browserName !== 'chromium' || isMobile, 'the telephone runs once per gate');",
        '});',
        "test.skipIf(process.platform !== 'linux')('linux only', () => {});",
        "test.skip('always skipped', () => {});",
        'test.skip(true);',
        "test.skipIf(true)('also always', () => {});",
        "test.only('focused', () => {});",
        '',
      ].join('\n'),
    );
    await appendFile(
      path.join(root, 'test/old.test.ts'),
      "test.skip(phoneStandMissing(), 'needs the carrier simulator');\n",
    );
    expect(
      (await findDiffWeakeningFindings({ root }))
        .filter((finding) => finding.rule === 'test-weakening-in-diff')
        .map((finding) => `${path.relative(root, finding.file)}:${finding.line}`)
        .sort(),
    ).toEqual([
      'test/old.test.ts:3',
      'test/phone.spec.ts:10',
      'test/phone.spec.ts:7',
      'test/phone.spec.ts:8',
      'test/phone.spec.ts:9',
    ]);
  });

  test('an unstaged rename that keeps the pattern and the content warns of nothing, and one that edits it is judged as a deletion and an addition', async () => {
    const root = await committedRepo({
      'test/old.test.ts': plainTest('old'),
    });
    await rename(
      path.join(root, 'test/old.test.ts'),
      path.join(root, 'test/new.test.ts'),
    );
    expect(await findDiffWeakeningFindings({ root })).toEqual([]);
    await appendFile(path.join(root, 'test/new.test.ts'), "test('more', () => {});\n");
    expect(
      (await findDiffWeakeningFindings({ root })).map((finding) =>
        path.relative(root, finding.file),
      ),
    ).toEqual(['test/old.test.ts']);
  });

  test('a changed source over the budget of one file is named, and the check still ends with its own verdict', async () => {
    /* 17 MB of one string literal, so the scan parses a tiny tree while the detector meets a large blob. */
    const big = `export const bundle = "${'x'.repeat(17 * 1024 * 1024)}";\n`;
    const root = await committedRepo({
      'vendor/big.js': big,
      'test/a.test.ts': plainTest('a'),
    });
    await appendFile(path.join(root, 'vendor/big.js'), 'export const extra = 1;\n');
    await writeFile(
      path.join(root, 'test/a.test.ts'),
      `import { test } from 'bun:test';\ntest.skip('a', () => {});\n`,
    );

    const findings = await findDiffWeakeningFindings({ root });
    expect(
      findings.map((finding) => [finding.rule, path.relative(root, finding.file)]),
    ).toEqual([
      ['test-weakening-in-diff', 'test/a.test.ts'],
      ['diff-weakening-not-inspected', 'vendor/big.js'],
      ['diff-weakening-not-inspected', 'vendor/big.js'],
    ]);
    expect(findings[1]?.detail).toContain('working tree side is');
    expect(findings[2]?.detail).toContain('HEAD side is');

    const run = await runCheck(root);
    expect(run.code).toBe(0);
    expect(run.err).toContain('vendor/big.js:1');
    expect(run.err).toContain('Diff weakening was not inspected in vendor/big.js');
  });

  test('a detector Git cannot answer is one review warning with the reason, and the check still ends with its own verdict', async () => {
    const root = await committedRepo({ 'test/a.test.ts': plainTest('a') });
    const tree = git(root, 'rev-parse', 'HEAD^{tree}').trim();
    await rm(path.join(root, '.git/objects', tree.slice(0, 2), tree.slice(2)));
    /* The control: Git itself refuses this diff, so the warning reports a real refusal. */
    expect(
      runProcessSync(['git', 'diff', '--name-status', 'HEAD'], root).exitCode,
    ).not.toBe(0);

    await expect(findDiffWeakeningFindings({ root })).rejects.toThrow('git diff');
    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toEqual([]);
    expect(verdict.reviewOnlyFindings).toMatchObject([
      { rule: 'diff-weakening-not-inspected', file: '.', severity: 'warning' },
    ]);
    const run = await runCheck(root);
    expect(run.code).toBe(0);
    expect(run.err).toContain('The diff weakening detector stopped');
  });

  test('build output and dependencies are not read, and a folder of source called build is', async () => {
    const root = await committedRepo({
      '.gitignore': 'dist/\n',
      'src/build/b.test.js': "test('b', () => {});\n",
      'packages/x/node_modules/y/index.test.js': "test('y', () => {});\n",
    });
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist/a.test.js'), "test.skip('a', () => {});\n");
    await rm(path.join(root, 'packages/x/node_modules/y/index.test.js'));
    expect(await findDiffWeakeningFindings({ root })).toEqual([]);

    await writeFile(
      path.join(root, 'src/build/b.test.js'),
      "test.skip('b', () => {});\n",
    );
    const found = await findDiffWeakeningFindings({ root });
    expect(found.map(({ file }) => path.relative(root, file))).toEqual([
      'src/build/b.test.js',
    ]);
  });
});
