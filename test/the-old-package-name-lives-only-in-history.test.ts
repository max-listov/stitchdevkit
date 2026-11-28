import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from './fixtures/run-process.ts';

const repositoryRoot = path.resolve(import.meta.dir, '..');

/** Retired multi-package directory layouts and split-package scopes that must not return to source. */
const FORMER_LAYOUT = [
  /@stitchdevkit\/(?:dist|release|quality)(?![A-Za-z0-9_])/u,
  /packages\/dist(?![A-Za-z0-9_-])/u,
  /(?<![\w/])packages\/(?:release|quality)\//u,
];

/** The files where a retired layout spelling is a deliberate fact (negative controls or incident note), each with its reason. */
const ALLOWED: ReadonlyMap<string, string> = new Map([
  [
    'packages/sdk/test/packed-package-contract.test.ts',
    'negative control asserting foreign scoped package archives are refused',
  ],
  [
    'packages/sdk/test/consumer-sdk-topology.test.ts',
    'negative control asserting a foreign scoped member is refused by sdk topology',
  ],
  [
    'packages/sdk/release/test/installed-cli-types.test.ts',
    'negative control asserting split-package scope directories are absent from node_modules',
  ],
  [
    'packages/sdk/release/test/fixtures/public-workload-launch.ts',
    'negative control asserting retired scoped subpath cannot be resolved',
  ],
  [
    'packages/sdk/release/src/runtime/manifest-build.ts',
    'comment explaining why unresolvable scoped subpaths fail runtime bundling',
  ],
  [
    'scripts/packaged-release-without-quality.ts',
    'smoke probe asserting retired scoped package names do not resolve',
  ],
  [
    'test/stale-references.test.ts',
    'comment describing stale package script references to retired scopes',
  ],
  [
    'test/release-task-results-resume.test.ts',
    'negative control asserting mismatched scoped package archive fails resume',
  ],
  ['CLAUDE.md', 'historical incident note naming the former packages/release path'],
  [
    'scripts/coverage-floor.ts',
    'measurement comment naming the path layout when the baseline was captured',
  ],
  ['test/the-old-package-name-lives-only-in-history.test.ts', 'this test'],
]);

/** Every line that carries a retired layout spelling, with its 1-based line number. */
export function formerNameLines(text: string): number[] {
  return text
    .split('\n')
    .flatMap((line, index) =>
      FORMER_LAYOUT.some((pattern) => pattern.test(line)) ? [index + 1] : [],
    );
}

const TEXT = /\.(?:[cm]?[jt]sx?|json|md|ya?ml|toml|grit|sh)$/u;

async function userText(): Promise<Map<string, string>> {
  const listed = await requireProcess(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    repositoryRoot,
  );
  const files = new Map<string, string>();
  for (const relative of listed.split('\0').filter(Boolean)) {
    if (!TEXT.test(relative)) continue;
    // tolerates: a file listed in git index but removed from the work tree; it holds no name to find.
    const text = await readFile(path.join(repositoryRoot, relative), 'utf8').catch(
      () => null,
    );
    if (text !== null) files.set(relative, text);
  }
  return files;
}

test('retired multi-package layouts stay only where explicitly justified, and an unused allowance is refused', async () => {
  const files = await userText();
  expect(files.size).toBeGreaterThan(1000);
  const stray: string[] = [];
  for (const [relative, text] of files)
    if (!ALLOWED.has(relative))
      for (const line of formerNameLines(text)) stray.push(`${relative}:${line}`);
  expect(stray).toEqual([]);
  for (const [relative, reason] of ALLOWED) {
    const text = files.get(relative);
    expect(text, `${relative} (${reason}) is not in the tree`).toBeDefined();
    expect(
      formerNameLines(text ?? '').length,
      `${relative} is allowed for "${reason}" but no longer holds a retired layout`,
    ).toBeGreaterThan(0);
  }
});

test('the scan finds retired layouts in ordinary modules and leaves stitchdevkit alone', () => {
  expect(formerNameLines("import { x } from '@stitchdevkit/dist/release';\n")).toEqual([
    1,
  ]);
  expect(formerNameLines('bun packages/dist/src/doctor-cli.ts\n')).toEqual([1]);
  expect(formerNameLines('bun packages/release/src/index.ts\n')).toEqual([1]);
  expect(formerNameLines("import { x } from 'stitchdevkit/release';\n")).toEqual([]);
  expect(formerNameLines('devkit-quality check && .devkit/gate.json\n')).toEqual([]);
  expect(formerNameLines('DEVKIT_NODE_ROOT=/tmp packages/sdk/src\n')).toEqual([]);
});
