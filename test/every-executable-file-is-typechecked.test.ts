import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from './fixtures/temp-root.ts';

const repositoryRoot = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

/**
 * Directories that hold no source of ours, so nothing in them is ours to check.
 *
 * `node_modules` is somebody else's published output, and build outputs are generated from
 * files that are checked. The package vendors nothing, so no `vendor` directory is excused.
 * `templates` are text a consumer receives: they import the consumer's own modules, so the
 * project they land in typechecks them, and a test here runs what can run without them.
 */
const NOT_OURS = new Set([
  'templates',
  'node_modules',
  'dist',
  'build',
  '.git',
  '.tsbuildinfo',
]);

async function executableTypeScript(from: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.devkit') continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (NOT_OURS.has(entry.name)) continue;
        await walk(full);
        continue;
      }
      /* A declaration file declares; it never runs, so nothing of it can be erased. */
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
      found.push(path.relative(from, full));
    }
  };
  await walk(from);
  return found.sort();
}

type Coverage = { base: string; patterns: string[] };

async function declaredCoverage(): Promise<Coverage[]> {
  const configs = ['tsconfig.json'];
  for (const entry of await readdir(path.join(repositoryRoot, 'packages'))) {
    configs.push(path.join('packages', entry, 'tsconfig.json'));
  }
  const coverage: Coverage[] = [];
  for (const relative of configs) {
    const text = await readFile(path.join(repositoryRoot, relative), 'utf8').catch(
      () => null,
    );
    if (text === null) continue;
    /* Comments are legal in a tsconfig and not in JSON. */
    const parsed: unknown = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
    const include =
      parsed !== null && typeof parsed === 'object' && 'include' in parsed
        ? parsed.include
        : null;
    if (!Array.isArray(include)) continue;
    coverage.push({
      base: path.dirname(relative),
      patterns: include.filter(
        (pattern): pattern is string => typeof pattern === 'string',
      ),
    });
  }
  return coverage;
}

/**
 * Whether a file falls inside a declared `include`, by the one rule those globs use
 * here: a prefix directory and a `.ts` suffix.
 *
 * Deliberately narrow. Reimplementing TypeScript's glob matching would put a second
 * implementation of it in this repository, and a check whose own matcher can be wrong
 * in a different way than the compiler's is worse than no check — it would report
 * coverage the compiler does not have. Every pattern in this repository is
 * `<dir>/**​/*.ts`, so that is the only shape understood, and a pattern of any other
 * shape fails the test below rather than being guessed at.
 */
const SIMPLE_INCLUDE = /^([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)\/\*\*\/\*\.ts$/;

function coveredBy(relativeToRoot: string, coverage: Coverage[]): string | null {
  for (const entry of coverage) {
    const prefix = entry.base === '.' ? '' : `${entry.base}/`;
    if (!relativeToRoot.startsWith(prefix)) continue;
    const inner = relativeToRoot.slice(prefix.length);
    /*
     * A package's own files belong to the package's config, not to the root's: the
     * root `include` names `scripts` and `test`, and a package also has directories
     * with those names. Without this, `packages/sdk/release/test/x.ts` would look covered
     * by the root config, which does not compile it — the exact lie this test exists
     * to refuse, dressed as a pass.
     */
    if (entry.base === '.' && inner.startsWith('packages/')) continue;
    for (const pattern of entry.patterns) {
      const directory = SIMPLE_INCLUDE.exec(pattern)?.[1];
      if (directory === undefined) continue;
      if (inner.startsWith(`${directory}/`)) return `${entry.base}:${pattern}`;
    }
  }
  return null;
}

/*
 * The rule this enforces is already written in the project's own instructions: a
 * package containing executable TypeScript must have a tsconfig covering every
 * executable path. Nothing enforced it, and a rule kept by memory is kept until the
 * first person who has not read it adds a directory.
 *
 * What an uncovered file costs is not a missing warning. A type-only import is erased
 * at run time, so a file nothing typechecks can import a module that does not exist
 * and run anyway — measured in a neighbouring project, where four acceptance scripts
 * imported a missing module for months and the red in the editor was read as noise
 * from the editor. The symptom named the wrong party, which is what an uncovered file
 * does to every defect inside it.
 */
describe('every executable TypeScript file is typechecked by some config', () => {
  test('the SDK workspace is source while generated and installed directories are excluded', async () => {
    const root = await tempRoot('typechecked-workspace-');
    const sources = [
      'packages/sdk/src/x.ts',
      'packages/sdk/release/src/x.ts',
      'packages/sdk/quality/src/x.ts',
    ];
    const excluded = [
      'packages/sdk/src/dist/generated.ts',
      'packages/sdk/node_modules/installed.ts',
      'dist/generated.ts',
      'packages/other/dist/generated.ts',
    ];
    for (const relative of [...sources, ...excluded]) {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'export const value = 1;\n');
    }
    expect(await executableTypeScript(root)).toEqual(sources.toSorted());
  });

  test('no file outside a declared include, and every include is a shape this test understands', async () => {
    const coverage = await declaredCoverage();
    expect(coverage.length).toBeGreaterThan(0);

    /*
     * First the patterns, because a pattern this matcher cannot read would make every
     * file under it silently uncovered — and the test would pass by understanding less.
     */
    const unreadable = coverage.flatMap((entry) =>
      entry.patterns
        .filter((pattern) => SIMPLE_INCLUDE.exec(pattern) === null)
        .map((pattern) => `${entry.base}:${pattern}`),
    );
    expect(unreadable).toEqual([]);

    const files = await executableTypeScript(repositoryRoot);
    expect(files.length).toBeGreaterThan(100);
    for (const domain of ['src', 'release/src', 'quality/src']) {
      expect(
        files.some((file) => file.startsWith(`packages/sdk/${domain}/`)),
        domain,
      ).toBe(true);
    }
    const uncovered = files.filter((file) => coveredBy(file, coverage) === null);
    if (uncovered.length > 0) {
      throw new Error(
        `${uncovered.length} executable file(s) are typechecked by no config, so a ` +
          'type-only import of a missing module would run: ' +
          `${uncovered.slice(0, 10).join(', ')}`,
      );
    }
  });

  /*
   * `coveredBy` is a matcher of its own, so it is shown a layout with a known answer: a
   * package's file belongs to the package's config, the root's config does not reach into the
   * packages, and a directory no include names is uncovered.
   */
  test('the matcher credits a file to the config that compiles it and to no other', () => {
    const coverage: Coverage[] = [
      { base: '.', patterns: ['scripts/**/*.ts', 'test/**/*.ts'] },
      {
        base: 'packages/sdk',
        patterns: [
          'src/**/*.ts',
          'release/src/**/*.ts',
          'release/test/**/*.ts',
          'quality/src/**/*.ts',
          'quality/test/**/*.ts',
        ],
      },
    ];
    expect(coveredBy('scripts/release.ts', coverage)).toBe('.:scripts/**/*.ts');
    expect(coveredBy('packages/sdk/src/x.ts', coverage)).toBe('packages/sdk:src/**/*.ts');
    expect(coveredBy('packages/sdk/release/src/x.ts', coverage)).toBe(
      'packages/sdk:release/src/**/*.ts',
    );
    expect(coveredBy('packages/sdk/release/test/x.ts', coverage)).toBe(
      'packages/sdk:release/test/**/*.ts',
    );
    expect(coveredBy('packages/sdk/quality/src/x.ts', coverage)).toBe(
      'packages/sdk:quality/src/**/*.ts',
    );
    expect(coveredBy('packages/sdk/quality/test/x.ts', coverage)).toBe(
      'packages/sdk:quality/test/**/*.ts',
    );
    expect(coveredBy('packages/sdk/release/tools/x.ts', coverage)).toBeNull();
    expect(coveredBy('packages/sdk/release/src-other/x.ts', coverage)).toBeNull();
    expect(coveredBy('packages/sdk/quality/src-other/x.ts', coverage)).toBeNull();
    expect(coveredBy('packages/sdk/test/x.ts', coverage)).toBeNull();
    expect(coveredBy('tools/x.ts', coverage)).toBeNull();
    expect(
      coveredBy('packages/sdk/release/src/x.ts', [
        { base: 'packages/sdk', patterns: ['release/**/src/*.ts'] },
      ]),
    ).toBeNull();
  });
});
