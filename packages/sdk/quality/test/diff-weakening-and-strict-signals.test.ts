import { describe, expect, test } from 'bun:test';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { parsePassportForCatalog } from '../src/passport.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import type { PolicyDeclaration } from '../src/policy-declaration.ts';
import { materialisePolicy } from '../src/policy-plugins.ts';
import {
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../src/policy-restricted-imports.ts';
import { findDiffWeakeningFindings } from '../src/semantic-diff-weakening.ts';
import { evaluateQuality } from '../src/verdict.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

function git(root: string, ...args: string[]): void {
  requireProcessSync(['git', ...args], root);
}

async function createRepo(
  files: Record<string, string>,
  options: { commit?: boolean } = {},
): Promise<string> {
  const root = await tempRoot('devkit-strict-signals-');
  /*
   * The package publishes every module under src, so what a fixture exports is the package's own:
   * the subject here is what the detectors say of the code, not who imports it. It declares the
   * zod the fixtures import, so the import boundary has nothing to say either.
   */
  const published = {
    'package.json': `${JSON.stringify({ name: 'collector', private: true, exports: { './*': './src/**' }, dependencies: { zod: '^4.0.0' } })}\n`,
  };
  for (const [relative, content] of Object.entries({ ...published, ...files })) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'quality-test@example.invalid');
  git(root, 'config', 'user.name', 'Quality Test');
  if (options.commit !== false) {
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'initial');
  }
  return root;
}

function passportJson(rules: object): string {
  return `${JSON.stringify(
    { schemaVersion: 1, identity: { repositoryId: 'example/collector' }, rules },
    null,
    2,
  )}\n`;
}

async function runCli(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('diff-based test and filter weakening detector', () => {
  test('positive controls: highlights added skip/todo/only/if/runIf/todoIf/each/x*/f*, Object.freeze allowlists, test-guard SELF_EXEMPTIONS, removed privacy regexes and JSONC rules.deferred growth', async () => {
    const root = await createRepo({
      '.passport.json': `{\n  // JSONC comment supported by passport reader\n  "schemaVersion": 1,\n  "identity": { "repositoryId": "example/collector" },\n  "rules": { "noBiomeProfile": "a fixture", "scan": { "roots": ["src"], "outside": [{ "path": "test", "reason": "a fixture" }] } }\n}\n`,
      'src/index.ts': 'export const ok = true;\n',
      'src/privacy-audit.ts': [
        'const SELF_EXEMPTIONS = Object.freeze(["known-fixture"]);',
        'const PATTERNS = [/token=[a-z]+/i, /secret=[0-9]+/i];',
        'export function scan(text: string) { return PATTERNS.some((re) => re.test(text)) && SELF_EXEMPTIONS.length > 0; }',
        '',
      ].join('\n'),
      'test/public-surface.test.ts': [
        "import { expect, test } from 'bun:test';",
        'const SELF_EXEMPTIONS = { "fixture.ts": "documented" };',
        "test('surface', () => { expect(Object.keys(SELF_EXEMPTIONS).length).toBe(1); });",
        '',
      ].join('\n'),
      'test/sample.test.ts': [
        "import { describe, expect, it, test } from 'bun:test';",
        "test('baseline', () => { expect(1).toBe(1); });",
        "describe('suite', () => { it('works', () => { expect(true).toBe(true); }); });",
        '',
      ].join('\n'),
    });

    /* Clean tree has zero diff-weakening findings. */
    expect(await findDiffWeakeningFindings({ root })).toEqual([]);

    /* 1. Add direct, chained, tagged-template and alias weakening calls in modified + untracked tests. */
    await writeFile(
      path.join(root, 'test/sample.test.ts'),
      [
        "import { describe, expect, it, test } from 'bun:test';",
        "test.skip('baseline', () => { expect(1).toBe(1); });",
        "it.todo('later');",
        "describe.concurrent.skip('conc', () => {});",
        "test.skipIf(true)('cond1', () => {});",
        "test.if(false)('cond2', () => {});",
        "test.runIf(false)('cond3', () => {});",
        "test.todoIf(true)('cond4', () => {});",
        "test.each([1, 2]).skip('each1', () => {});",
        "test.skip.each([1, 2])('each2', () => {});",
        "test.skip.each`a | b`('each3', () => {});",
        "xit('alias1', () => {});",
        "xtest('alias2', () => {});",
        "xdescribe('alias3', () => {});",
        "fit('alias4', () => {});",
        "ftest('alias5', () => {});",
        "fdescribe('alias6', () => {});",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'test/untracked.test.ts'),
      [
        "import { test } from 'bun:test';",
        "test.skip('brand new skip', () => {});",
        '',
      ].join('\n'),
    );

    /* 2. Expand Object.freeze allowlist + drop regex in privacy-audit.ts, and expand SELF_EXEMPTIONS in test/public-surface.test.ts. */
    await writeFile(
      path.join(root, 'src/privacy-audit.ts'),
      [
        'const SELF_EXEMPTIONS = Object.freeze(["known-fixture", "sneaky-waiver"]);',
        'const PATTERNS = [/token=[a-z]+/i];',
        'export function scan(text: string) { return PATTERNS.some((re) => re.test(text)) && SELF_EXEMPTIONS.length > 0; }',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'test/public-surface.test.ts'),
      [
        "import { expect, test } from 'bun:test';",
        'const SELF_EXEMPTIONS = { "fixture.ts": "documented", "leak.ts": "sneaky" };',
        "test('surface', () => { expect(Object.keys(SELF_EXEMPTIONS).length).toBe(2); });",
        '',
      ].join('\n'),
    );

    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toEqual([]);
    const testWeakenings = verdict.reviewOnlyFindings.filter(
      (finding) => finding.rule === 'test-weakening-in-diff',
    );
    const filterWeakenings = verdict.reviewOnlyFindings.filter(
      (finding) => finding.rule === 'filter-weakening-in-diff',
    );
    expect(testWeakenings).toHaveLength(17);
    expect(testWeakenings.map((finding) => finding.file)).toContain(
      'test/sample.test.ts',
    );
    expect(testWeakenings.map((finding) => finding.file)).toContain(
      'test/untracked.test.ts',
    );

    expect(filterWeakenings).toHaveLength(3);
    expect(
      filterWeakenings.some(
        (finding) =>
          finding.file === 'src/privacy-audit.ts' &&
          finding.detail?.includes('SELF_EXEMPTIONS'),
      ),
    ).toBe(true);
    expect(
      filterWeakenings.some(
        (finding) =>
          finding.file === 'src/privacy-audit.ts' &&
          finding.detail?.includes('regex pattern count'),
      ),
    ).toBe(true);
    expect(
      filterWeakenings.some(
        (finding) =>
          finding.file === 'test/public-surface.test.ts' &&
          finding.detail?.includes('SELF_EXEMPTIONS'),
      ),
    ).toBe(true);

    await typecheckedBy(root, ['src/**/*.ts']);
    const run = await runCli(['check'], root);
    expect(run.code).toBe(0);
    expect(run.err).toContain('findings for review');

    /* 3. Adding rules.deferred inside a JSONC .passport.json is caught as filter-weakening-in-diff. */
    await writeFile(
      path.join(root, '.passport.json'),
      `{\n  // JSONC comment\n  "schemaVersion": 1,\n  "identity": { "repositoryId": "example/collector" },\n  "rules": {\n    "scan": { "roots": ["src"] },\n    "deferred": { "silent-catch": "deferred under red build", },\n  },\n}\n`,
    );
    const afterPassportEdit = await findDiffWeakeningFindings({ root });
    expect(
      afterPassportEdit.some(
        (finding) =>
          finding.rule === 'filter-weakening-in-diff' &&
          finding.file.endsWith('.passport.json') &&
          finding.detail.includes('silent-catch'),
      ),
    ).toBe(true);

    /* 4. A folder newly left out of the checks is caught the same way. */
    await writeFile(
      path.join(root, '.passport.json'),
      passportJson({
        noBiomeProfile: 'a fixture',
        scan: {
          roots: ['src'],
          outside: [
            { path: 'test', reason: 'a fixture' },
            { path: 'probes', reason: 'x' },
          ],
        },
      }),
    );
    expect(
      (await findDiffWeakeningFindings({ root }))
        .filter((finding) => finding.file.endsWith('.passport.json'))
        .map((finding) => finding.snippet),
    ).toEqual(['rules.scan.outside +[probes]']);
  });

  test('subdirectory checkout, file renames, net-added capping and rules.deferred suppression work cleanly', async () => {
    const monorepo = await createRepo({
      'packages/sub/.passport.json': passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
      }),
      'packages/sub/src/index.ts': 'export const ok = true;\n',
      'packages/sub/test/old.test.ts': [
        "import { expect, test } from 'bun:test';",
        "test('stable case one', () => { expect(1 + 1).toBe(2); });",
        "test('stable case two', () => { expect(2 + 2).toBe(4); });",
        "test('stable case three', () => { expect(3 + 3).toBe(6); });",
        "test.skip('existing', () => {});",
        '',
      ].join('\n'),
      'packages/other/test/other.test.ts': [
        "import { test } from 'bun:test';",
        "test('other', () => {});",
        '',
      ].join('\n'),
    });
    const subRoot = path.join(monorepo, 'packages/sub');

    /* Rename test file keeping the same 1 skip (staged so git -M detects rename) -> 0 false findings; unrelated sibling change ignored. */
    await rename(
      path.join(subRoot, 'test/old.test.ts'),
      path.join(subRoot, 'test/renamed.test.ts'),
    );
    git(monorepo, 'add', 'packages/sub/test');
    await writeFile(
      path.join(monorepo, 'packages/other/test/other.test.ts'),
      "import { test } from 'bun:test';\ntest.skip('other pkg', () => {});\n",
    );
    expect(await findDiffWeakeningFindings({ root: subRoot })).toEqual([]);

    /* Editing the existing skip AND adding 1 new skip caps reported findings to exact net delta (1). */
    await writeFile(
      path.join(subRoot, 'test/renamed.test.ts'),
      [
        "import { expect, test } from 'bun:test';",
        "test('stable case one', () => { expect(1 + 1).toBe(2); });",
        "test('stable case two', () => { expect(2 + 2).toBe(4); });",
        "test('stable case three', () => { expect(3 + 3).toBe(6); });",
        "test.skip('existing renamed text', () => {});",
        "test.skip('newly added skip', () => {});",
        '',
      ].join('\n'),
    );
    const subFindings = await findDiffWeakeningFindings({ root: subRoot });
    expect(subFindings).toHaveLength(1);
    expect(subFindings[0]?.rule).toBe('test-weakening-in-diff');

    /* Deferring test-weakening-in-diff in a materialised policy suppresses it in evaluateQuality. */
    const declaration: PolicyDeclaration = {
      biomeProfile: 'strict',
      deferred: { 'test-weakening-in-diff': 'temporary migration waiver' },
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
    };
    const deferredRoot = await createRepo({
      '.passport.json': passportJson({
        biomeProfile: 'strict',
        scan: { roots: ['src'] },
        deferred: declaration.deferred,
      }),
      'src/index.ts': 'export const ok = true;\n',
      'test/a.test.ts': "import { test } from 'bun:test';\ntest('ok', () => {});\n",
    });
    const pluginDir = path.join(deferredRoot, '.devkit', 'plugins');
    for (const [name, content] of materialisePolicy({
      declaration,
      packageRoot: PACKAGE_ROOT,
    })) {
      await Bun.write(path.join(pluginDir, name), content);
    }
    await Bun.write(
      path.join(pluginDir, RESTRICTED_IMPORTS_FILE),
      renderRestrictedImports(declaration),
    );
    await writeFile(
      path.join(deferredRoot, 'biome.json'),
      `${JSON.stringify({ extends: [`./.devkit/plugins/${RESTRICTED_IMPORTS_FILE}`], plugins: ['./.devkit/plugins/no-raw-ui-primitives.grit'] }, null, 2)}\n`,
    );
    git(deferredRoot, 'add', '.');
    git(deferredRoot, 'commit', '-m', 'materialised');
    await writeFile(
      path.join(deferredRoot, 'test/a.test.ts'),
      "import { test } from 'bun:test';\ntest.skip('deferred skip', () => {});\n",
    );
    const deferredVerdict = await evaluateQuality({ root: deferredRoot });
    expect(deferredVerdict.reviewOnlyFindings).toEqual([]);
    expect(deferredVerdict.deferredRules).toEqual(['test-weakening-in-diff']);
  });

  test('negative controls: untouched skips, removed skips, strings/comments, stronger privacy rules, non-Git and unborn HEAD produce zero findings', async () => {
    const root = await createRepo({
      '.passport.json': passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
      }),
      'src/privacy-audit.ts': [
        'const EXEMPTIONS = new Set(["a", "b"]);',
        'const PATTERNS = [/token=[a-z]+/i];',
        'export const count = EXEMPTIONS.size + PATTERNS.length;',
        '',
      ].join('\n'),
      'src/cli-options.ts': 'export const ALLOWED_OPTIONS = new Set(["--help"]);\n',
      'test/sample.test.ts': [
        "import { expect, test } from 'bun:test';",
        "test.skip('preexisting skip', () => { expect(1).toBe(1); });",
        "test('normal', () => { expect(1).toBe(1); });",
        '',
      ].join('\n'),
    });

    await writeFile(
      path.join(root, 'test/sample.test.ts'),
      [
        "import { expect, test } from 'bun:test';",
        "// Previously used test.skip('old') and it.todo('old')",
        "const fixture = \"test.skip('inside string', () => {}); it.only('x', () => {});\";",
        'function testRequiring(_cap: string, fn: () => void) { fn(); }',
        "testRequiring('linux', () => { expect(fixture.length).toBeGreaterThan(0); });",
        "test('normal', () => { expect(2).toBe(2); });",
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(root, 'src/privacy-audit.ts'),
      [
        'const EXEMPTIONS = new Set(["a"]);',
        'const PATTERNS = [/token=[a-z]+/i, /bearer\\s+[a-z0-9]+/i];',
        'export const count = EXEMPTIONS.size + PATTERNS.length;',
        '',
      ].join('\n'),
    );
    /* Ordinary non-privacy ALLOWED_OPTIONS growth should not trigger noisy filter-weakening warnings. */
    await writeFile(
      path.join(root, 'src/cli-options.ts'),
      'export const ALLOWED_OPTIONS = new Set(["--help", "--json"]);\n',
    );

    expect(await findDiffWeakeningFindings({ root })).toEqual([]);
    const verdict = await evaluateQuality({ root });
    expect(verdict.reviewOnlyFindings).toEqual([]);
    expect(verdict.blockingFindings).toEqual([]);

    const unborn = await createRepo(
      { 'test/a.test.ts': "test.skip('unborn', () => {});\n" },
      { commit: false },
    );
    expect(await findDiffWeakeningFindings({ root: unborn })).toEqual([]);

    const nonGit = await tempRoot('devkit-diff-nongit-');
    await writeFile(path.join(nonGit, 'a.test.ts'), "test.skip('nongit', () => {});\n");
    expect(await findDiffWeakeningFindings({ root: nonGit })).toEqual([]);
  });
});

describe('optional strictSignals profile in .passport.json', () => {
  test('passport schema validates strictSignals (refusing empty, unknown key, empty array, trailing slash and escaping path) and stays compatible with catalog readers', () => {
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/collector' },
        rules: {
          noBiomeProfile: 'a fixture',
          scan: { roots: ['src'] },
          strictSignals: {
            externalReaders: ['src/external'],
            collectors: ['src/collectors'],
          },
        },
      }).success,
    ).toBe(true);

    for (const invalidStrictSignals of [
      {},
      { externalReaders: [] },
      { collectors: [] },
      { externalReaders: ['../outside'] },
      { externalReaders: ['src/external/'] },
      { externalReaders: ['src/external'], unknownKey: true },
    ]) {
      expect(
        PassportSchema.safeParse({
          schemaVersion: 1,
          identity: { repositoryId: 'example/collector' },
          rules: { strictSignals: invalidStrictSignals },
        }).success,
      ).toBe(false);
    }

    const cataloged = parsePassportForCatalog({
      text: passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
        strictSignals: { collectors: ['src/collectors'] },
      }),
      root: 'synthetic-strict-signals',
    });
    expect(cataloged.identity.repositoryId).toBe('example/collector');
  });

  test('projects WITHOUT rules.strictSignals incur zero findings on z.strictObject and collector fallbacks', async () => {
    const root = await createRepo({
      '.passport.json': passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
      }),
      'src/external/upstream.ts': [
        "import { z } from 'zod';",
        'export const UpstreamSchema = z.strictObject({ id: z.string() });',
        'export const OtherSchema = z.object({ a: z.string() }).strict();',
        '',
      ].join('\n'),
      'src/collectors/metrics.ts': [
        'export async function collect(read: () => Promise<string[] | undefined>) {',
        '  const rows = (await read().catch(() => [])) ?? [];',
        '  try {',
        '    return rows;',
        '  } catch {',
        '    return [];',
        '  }',
        '}',
        '',
      ].join('\n'),
    });

    const verdict = await evaluateQuality({ root });
    expect(verdict.blockingFindings).toEqual([]);
    expect(verdict.reviewOnlyFindings).toEqual([]);
    await typecheckedBy(root, ['src/**/*.ts']);
    expect((await runCli(['check'], root)).code).toBe(0);
  });

  test('positive and negative controls when rules.strictSignals is opted in: handles regex/template/JSX comments, leading blank lines, multiline JSDoc, wrapped declarations, TS casts, .then rejection, void 0 and prefix boundaries', async () => {
    const root = await createRepo({
      '.passport.json': passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
        strictSignals: {
          externalReaders: ['src/external'],
          collectors: ['src/collectors'],
        },
      }),
      /* Internal contracts AND sibling prefix src/external-v2 stay 100% clean. */
      'src/internal/contract.ts': [
        "import { z } from 'zod';",
        'export const InternalContract = z.strictObject({ version: z.literal(1) });',
        'export function list(values?: string[]) { return values ?? []; }',
        '',
      ].join('\n'),
      'src/external-v2/sibling.ts': [
        "import { z } from 'zod';",
        'export const SiblingContract = z.strictObject({ id: z.string() });',
        '',
      ].join('\n'),
      /* Leading blank line regression: must terminate immediately and catch line 2. */
      'src/collectors/leading-blank.ts': [
        '',
        'export const f = (xs?: string[]) => xs ?? [];',
        '',
      ].join('\n'),
      /* External reader with regex quotes, TSX apostrophe, JSDoc, multiline // block, wrapped =, and non-strict-external trap. */
      'src/external/reader.tsx': [
        "import { strictObject, z } from 'zod';",
        'export const StripQuote = (x: string) => x.replace(/\'/g, "");',
        "export const Label = () => <p>Don't panic</p>;",
        'export const BadStrict = z.strictObject({ id: z.string() });',
        'export const BadImported = strictObject({ id: z.string() });',
        'export const BadChained = z.object({ id: z.string() }).strict();',
        'export const BadFakeString = z.strictObject({ note: z.literal("// strict-external: fake") });',
        '// strict-external:',
        'export const BadEmptyReason = z.strictObject({ id: z.string() });',
        '// non-strict-external: misleading prefix',
        'export const BadPrefixTrap = z.strictObject({ id: z.string() });',
        '/**',
        ' * strict-external: upstream protocol rejects unknown fields by design',
        ' */',
        'export const GoodJsdoc = z.strictObject({ id: z.string() });',
        '// strict-external: pinned wire contract',
        '// see protocol spec section 4',
        'export const GoodMultiline =\n  z.strictObject({ id: z.string() });',
        'export const GoodLoose = z.looseObject({ id: z.string() });',
        'export const GoodStrip = z.object({ id: z.string() });',
        'const customBuilder = { strict: () => ({ ok: true }) };',
        'export const NonZod = customBuilder.strict();',
        '',
      ].join('\n'),
      /* Test file inside externalReaders must not false-positive. */
      'src/external/reader.test.ts': [
        "import { z } from 'zod';",
        'export const TestStrict = z.strictObject({ id: z.string() });',
        '',
      ].join('\n'),
      /* Collector covering TS casts, void 0, .then rejection, unrelated comments, receiver comments, regex /* and // traps. */
      'src/collectors/poll.ts': [
        'export async function pollBad(fetchRows: (opts?: { timeout: number }) => Promise<string[] | undefined>, text: string) {',
        '  const a = (await fetchRows()) ?? ([] as string[]);',
        '  const b = (/[//]/.test(text) ? await fetchRows() : undefined) ?? ([]);',
        '  const c = await fetchRows().catch(() => [] as string[]);',
        '  const d = await fetchRows().catch(() => ({}) as Record<string, never>);',
        '  const e = await fetchRows().catch(() => void 0);',
        '  const f = await fetchRows().then((rows) => rows, () => []);',
        '  const g = await fetchRows({',
        '    // 5s network budget (receiver comment must NOT excuse .catch)',
        '    timeout: 5000,',
        '  }).catch(() => null);',
        '  const unrelated = 1; // unrelated trailing comment',
        '',
        '  const h = (await fetchRows()) ?? [];',
        '  let items: string[] = [];',
        '  try {',
        '    await fetchRows();',
        '  } catch {',
        '    items = [];',
        '  }',
        '  try {',
        '    await fetchRows();',
        '  } catch {',
        '    return undefined;',
        '  }',
        '  try {',
        '    await fetchRows();',
        '  } catch {',
        '    return;',
        '  }',
        '  return [a, b, c, d, e, f, g, h, items];',
        '}',
        'export async function pollGood(fetchRows: () => Promise<string[] | undefined>, log: (err: unknown) => void, text: string) {',
        '  const hasSlashStar = /[/*]/.test(text);',
        '  /*',
        '   * tolerates: upstream omits the optional tags array when it has no entries.',
        '   */',
        '  const a = hasSlashStar ? ((await fetchRows()) ?? []) : [];',
        '  const b = await fetchRows().catch(() => /* tolerates: optional metric */ []);',
        [
          '  const c = `x=$',
          '{/* tolerates: optional template fallback */ (await fetchRows()) ?? []}`;',
        ].join(''),
        '  try {',
        '    const rows = await fetchRows();',
        '    return rows ?? ["sentinel"];',
        '  } catch (error) {',
        '    log(error);',
        '    return [];',
        '  }',
        '}',
        '',
      ].join('\n'),
      /* Test file inside collectors must not false-positive. */
      'src/collectors/poll.test.ts': [
        'export function fixture(xs?: string[]) { return xs ?? []; }',
        '',
      ].join('\n'),
    });

    const verdict = await evaluateQuality({ root });
    const strictExternalFindings = verdict.blockingFindings.filter(
      (finding) => finding.rule === 'strict-object-on-external-reader',
    );
    const collectorFindings = verdict.blockingFindings.filter(
      (finding) => finding.rule === 'unexplained-collector-fallback',
    );

    /* Exactly the 6 unexcused Zod strict calls in src/external/reader.tsx; 0 in internal, sibling or test files. */
    expect(
      strictExternalFindings.map((finding) => `${finding.file}:${finding.line}`),
    ).toEqual([
      'src/external/reader.tsx:4',
      'src/external/reader.tsx:5',
      'src/external/reader.tsx:6',
      'src/external/reader.tsx:7',
      'src/external/reader.tsx:9',
      'src/external/reader.tsx:11',
    ]);

    /* Leading blank line + exact 11 unexplained fallbacks in pollBad (with exact .catch line 11!); 0 in pollGood, internal or test files. */
    expect(collectorFindings.map((finding) => `${finding.file}:${finding.line}`)).toEqual(
      [
        'src/collectors/leading-blank.ts:2',
        'src/collectors/poll.ts:2',
        'src/collectors/poll.ts:3',
        'src/collectors/poll.ts:4',
        'src/collectors/poll.ts:5',
        'src/collectors/poll.ts:6',
        'src/collectors/poll.ts:7',
        'src/collectors/poll.ts:11',
        'src/collectors/poll.ts:14',
        'src/collectors/poll.ts:18',
        'src/collectors/poll.ts:23',
        'src/collectors/poll.ts:28',
      ],
    );

    const run = await runCli(['check'], root);
    expect(run.code).toBe(1);
    expect(run.err).toContain('src/external/reader.tsx:4');
    expect(run.err).toContain('src/collectors/poll.ts:11');

    /* Bare empty catch {} in a collector reports silent-catch once without duplicating unexplained-collector-fallback. */
    await writeFile(
      path.join(root, 'src/collectors/bare.ts'),
      'export async function bare(fn: () => Promise<void>) { try { await fn(); } catch {} }\n',
    );
    const bareVerdict = await evaluateQuality({ root });
    const bareFindings = bareVerdict.blockingFindings.filter(
      (finding) => finding.file === 'src/collectors/bare.ts',
    );
    expect(bareFindings.map((finding) => finding.rule)).toEqual(['silent-catch']);
  });

  test('an external reader that takes Zod from zod/mini is judged like one that takes it from zod', async () => {
    const root = await createRepo({
      '.passport.json': passportJson({
        noBiomeProfile: 'a fixture',
        scan: { roots: ['src'] },
        strictSignals: { externalReaders: ['src/external'] },
      }),
      'src/external/mini.ts': [
        "import * as z from 'zod/mini';",
        "import { strictObject } from 'zod/v4/mini';",
        'export const Mini = z.strictObject({ id: z.string() });',
        'export const MiniImported = strictObject({ id: z.string() });',
        '',
      ].join('\n'),
    });
    const verdict = await evaluateQuality({ root });
    expect(
      verdict.blockingFindings
        .filter((finding) => finding.rule === 'strict-object-on-external-reader')
        .map((finding) => `${finding.file}:${finding.line}`),
    ).toEqual(['src/external/mini.ts:3', 'src/external/mini.ts:4']);
  });
});
