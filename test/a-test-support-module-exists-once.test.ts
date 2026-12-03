import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  CORE_LANE_TESTS,
  RELEASE_LANE_TESTS,
  SHARED_TEST_SUPPORT_FILES,
} from '../scripts/runtime-generation-lane.ts';

/*
 * What every test package needs of its tests exists once, at `test/fixtures/<name>.ts`, and the
 * packages import it by relative path (tests are not shipped, so no production package depends
 * on another through it): the temporary roots (`temp-root`), the one bounded runner of a
 * process a test starts and the one reader of a child's pipes (`run-process`), the gate that
 * turns a skipped privileged test into a red one (`native-required`), the one polling loop
 * (`until`). A copy in a package is a second place to fix the same behaviour, and the copies
 * drift: the two that existed of the process runner differed in one import, and a fix to one
 * would have reached half the tests.
 *
 * Three things keep it so. No two fixture modules share a name, whatever directory they sit in.
 * No test turns a child's pipe into text by hand: `collectProcess`, `collectProcessBytes` and
 * `streamText` own that, so the decoding, the empty read of a pipe the process did not open and
 * the concurrent read that keeps a full pipe from holding the exit back have one definition.
 * And a shared module a copied test imports is one the installed lane carries: the lane copies
 * the packages' tests into a consumer, where the root `test/` does not exist.
 */

const repositoryRoot = path.resolve(import.meta.dir, '..');

/** The modules the packages share; each is defined once, in the root `test/fixtures`. */
const SHARED_MODULES: readonly string[] = [
  'git',
  'native-required',
  'run-process',
  'temp-root',
  'until',
  'fixture-timing',
  'linux-cgroup',
  'prepared-sdk',
];

const FIXTURE_AREAS = [
  'test/fixtures/**/*.ts',
  'packages/sdk/test/fixtures/**/*.ts',
  'packages/sdk/release/test/fixtures/**/*.ts',
  'packages/sdk/quality/test/fixtures/**/*.ts',
];
const TEST_AREAS = [
  'test/**/*.ts',
  'packages/sdk/test/**/*.ts',
  'packages/sdk/release/test/**/*.ts',
  'packages/sdk/quality/test/**/*.ts',
];

async function files(areas: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const area of areas)
    found.push(
      ...(await Array.fromAsync(new Bun.Glob(area).scan({ cwd: repositoryRoot }))),
    );
  return found.filter((file) => !file.includes('node_modules')).sort();
}

async function read(file: string): Promise<string> {
  return await Bun.file(path.join(repositoryRoot, file)).text();
}

/** Module names (without extension) that more than one of the given paths defines. */
function repeatedModuleNames(paths: readonly string[]): string[] {
  const seen = new Map<string, number>();
  for (const file of paths) {
    const name = path.basename(file, '.ts');
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  return [...seen].filter(([, count]) => count > 1).map(([name]) => name);
}

/**
 * Whether a source turns a child's pipe into text or bytes by hand: a `Response` around a
 * `.stdout` or `.stderr`, a stream method called on one, or Bun's stream readers.
 */
function readsAPipeByHand(source: string): boolean {
  return (
    /new Response\(\s*[\w.]+\.(?:stdout|stderr)\b/.test(source) ||
    /\.(?:stdout|stderr)\.(?:text|json|bytes|blob|arrayBuffer)\(/.test(source) ||
    /\breadableStreamTo(?:Text|ArrayBuffer|Bytes|Blob|JSON)\(/.test(source)
  );
}

interface Exemption {
  file: string;
  because: string;
}

/**
 * The only files that read a pipe by hand, each with the reason it cannot call the shared
 * reader. The shared reader itself is not among them: it names its parameter `stream`, and a
 * pipe only becomes a child's by the property that carries it.
 */
const HAND_READS: readonly Exemption[] = [
  {
    file: 'packages/sdk/release/test/fixtures/public-workload-consumer.ts',
    because:
      'a program the test compiles into a standalone binary that has no module graph to import from; relaying the bytes of its child is what it is',
  },
];

/** The root `test/fixtures` modules a source imports by a relative path, by name. */
function importedSharedModules(source: string, fromDirectory: string): string[] {
  const found: string[] = [];
  const specifiers = source.matchAll(
    /(?:from\s+|import\s*(?:\(\s*)?)(['"])(\.{1,2}\/[^'"]+)\1/g,
  );
  for (const [, , specifier] of specifiers) {
    if (specifier === undefined) continue;
    const resolved = path
      .relative(repositoryRoot, path.resolve(repositoryRoot, fromDirectory, specifier))
      .replace(/\.ts$/u, '');
    const match = /^test\/fixtures\/([^/]+)$/u.exec(resolved);
    if (match?.[1] !== undefined) found.push(match[1]);
  }
  return found;
}

describe('a shared test module is defined once', () => {
  test('no two fixture modules share a name', async () => {
    const fixtures = await files(FIXTURE_AREAS);
    expect(fixtures).toContain('test/fixtures/run-process.ts');
    expect(fixtures.some((file) => file.startsWith('packages/sdk/release/'))).toBeTrue();
    expect(repeatedModuleNames(fixtures)).toEqual([]);
  });

  test('the detector sees a repeated name and not a distinct one', () => {
    expect(
      repeatedModuleNames([
        'test/fixtures/run-process.ts',
        'packages/sdk/release/test/fixtures/run-process.ts',
        'packages/sdk/test/fixtures/native-required.ts',
      ]),
    ).toEqual(['run-process']);
    expect(
      repeatedModuleNames([
        'test/fixtures/run-process.ts',
        'packages/sdk/release/test/fixtures/loopback-host.ts',
      ]),
    ).toEqual([]);
  });

  test('every shared module lives in the root test directory and in no package', async () => {
    for (const name of SHARED_MODULES) {
      expect(
        await Bun.file(path.join(repositoryRoot, `test/fixtures/${name}.ts`)).exists(),
      ).toBeTrue();
      for (const area of FIXTURE_AREAS.slice(1)) {
        const copies = (await files([area])).filter(
          (file) => path.basename(file, '.ts') === name,
        );
        expect(copies).toEqual([]);
      }
    }
  });
});

describe('a child process is read through the shared reader', () => {
  test('no test reads a pipe of a process by hand', async () => {
    const exempt = new Set(HAND_READS.map((entry) => entry.file));
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of await files(TEST_AREAS)) {
      if (file === 'test/a-test-support-module-exists-once.test.ts') continue;
      scanned += 1;
      if (readsAPipeByHand(await read(file)) && !exempt.has(file)) offenders.push(file);
    }
    expect(scanned).toBeGreaterThan(500);
    expect(offenders).toEqual([]);
  });

  test('every exemption still reads a pipe by hand, so the list cannot rot', async () => {
    for (const entry of HAND_READS) {
      expect(entry.because.length).toBeGreaterThan(20);
      expect([entry.file, readsAPipeByHand(await read(entry.file))]).toEqual([
        entry.file,
        true,
      ]);
    }
  });

  test('the shared reader offers the three forms a test needs', async () => {
    const shared = await read('test/fixtures/run-process.ts');
    for (const name of ['collectProcess', 'collectProcessBytes', 'streamText'])
      expect(shared).toContain(`export async function ${name}(`);
  });

  test('the detector sees every hand-rolled form and not the shared reader', () => {
    expect(readsAPipeByHand('await new Response(child.stdout).text()')).toBeTrue();
    expect(readsAPipeByHand('new Response(proc.stderr).arrayBuffer()')).toBeTrue();
    expect(
      readsAPipeByHand('const text = await new Response(\n  child.stdout,\n).text();'),
    ).toBeTrue();
    expect(readsAPipeByHand('await child.stdout.text()')).toBeTrue();
    expect(readsAPipeByHand('await Bun.readableStreamToText(child.stderr)')).toBeTrue();
    /* The negative controls: the shared reader, a Response around a body that is not a pipe. */
    expect(
      readsAPipeByHand('const { stdout } = await collectProcess(child);'),
    ).toBeFalse();
    expect(readsAPipeByHand('const text = await streamText(child.stderr);')).toBeFalse();
    expect(readsAPipeByHand('return new Response("ok", { status: 200 });')).toBeFalse();
    expect(readsAPipeByHand('await new Response(Bun.stdin.stream()).text()')).toBeFalse();
    expect(readsAPipeByHand('result.stdout.length')).toBeFalse();
  });
});

describe('the installed lane carries every shared module the tests it runs import', () => {
  const LANE_AREAS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['packages/sdk/release/test', RELEASE_LANE_TESTS],
    ['packages/sdk/test', CORE_LANE_TESTS],
  ];

  /** The test directory files a lane test reaches by relative imports, with the root fixtures they import. */
  async function reachedBy(): Promise<{ modules: Map<string, string>; visited: number }> {
    const modules = new Map<string, string>();
    const visited = new Set<string>();
    const queue: string[] = LANE_AREAS.flatMap(([directory, tests]) =>
      tests.map((name) => path.posix.join(directory, name)),
    );
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (visited.has(file)) continue;
      visited.add(file);
      const source = await read(file);
      const here = path.dirname(file);
      for (const [, , specifier] of source.matchAll(
        /(?:from\s+|import\s*(?:\(\s*)?)(['"])(\.{1,2}\/[^'"]+)\1/g,
      )) {
        if (specifier === undefined) continue;
        const target = path
          .relative(repositoryRoot, path.resolve(repositoryRoot, here, specifier))
          .replace(/\.ts$/u, '');
        const shared = /^test\/fixtures\/([^/]+)$/u.exec(target);
        if (shared?.[1] !== undefined) modules.set(shared[1], file);
        else if (/^packages\/sdk\/(?:release\/)?test\//u.test(target))
          for (const candidate of [`${target}.ts`, `${target}/index.ts`])
            if (await Bun.file(path.join(repositoryRoot, candidate)).exists())
              queue.push(candidate);
      }
    }
    return { modules, visited: visited.size };
  }

  test('a shared module a lane test reaches is listed in the lane', async () => {
    const listed = new Set(
      SHARED_TEST_SUPPORT_FILES.map((file) => path.basename(file, '.ts')),
    );
    const { modules, visited } = await reachedBy();
    /* The walk must have followed the fixtures, or an empty finding says nothing. */
    expect(visited).toBeGreaterThan(LANE_AREAS.flatMap(([, tests]) => tests).length);
    expect(modules.size).toBeGreaterThan(0);
    expect(
      [...modules]
        .filter(([name]) => !listed.has(name))
        .map(([name, from]) => `${from}: ${name}`),
    ).toEqual([]);
  });

  test('the lane lists only shared modules that exist in the source tree', async () => {
    for (const file of SHARED_TEST_SUPPORT_FILES) {
      expect(await Bun.file(path.join(repositoryRoot, file)).exists()).toBeTrue();
      expect(SHARED_MODULES).toContain(path.basename(file, '.ts'));
    }
  });

  test('the import reader finds a root fixture at any depth and ignores the rest', () => {
    expect(
      importedSharedModules(
        "import { runProcess } from '../../../../test/fixtures/run-process';",
        'packages/sdk/release/test',
      ),
    ).toEqual(['run-process']);
    expect(
      importedSharedModules(
        "import { until } from '../../../../../test/fixtures/until';\nconst lazy = import('../../../../../test/fixtures/temp-root');",
        'packages/sdk/release/test/fixtures',
      ),
    ).toEqual(['until', 'temp-root']);
    expect(
      importedSharedModules(
        "import { a } from './fixtures/run-process';\nimport { b } from '../src/until';\nimport { c } from 'zod';",
        'packages/sdk/release/test',
      ),
    ).toEqual([]);
  });
});
