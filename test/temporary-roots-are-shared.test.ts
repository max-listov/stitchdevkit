import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { coverageTestCommand } from '../scripts/coverage-test-run.ts';

/**
 * A test that needs a directory asks `temporaryRoots()` for it.
 *
 * The helper is one module, `test/fixtures/temp-root.ts`, imported by relative path from
 * every test package; tests are not shipped, so no production package imports another
 * through it. Everything it replaced was the same eight lines written again in each file
 * — a list, a hook, a `splice`, an `rm` — and every copy drifted: a hook that forgot a
 * root, a list cleared without removing anything, a literal `/tmp` that left the run's
 * scratch container. This file keeps the count of copies at zero, by shape and not by
 * name: a registry is recognised by what it does, so a new one named `stagings` is caught
 * as readily as one named `roots`.
 *
 * It is a scan of source text, not a lint rule, on purpose. The repository's lint plugins
 * are shipped to consumers, and a rule about this repository's own fixture path has no
 * business in theirs.
 */

const repositoryRoot = path.resolve(import.meta.dir, '..');
const SHARED_HELPER = 'test/fixtures/temp-root.ts';
const THIS_FILE = 'test/temporary-roots-are-shared.test.ts';

/** Where tests live: the root suite and each package's. One pattern each: a brace group holding a slash matches nothing. */
const TEST_AREAS = [
  'test/**/*.ts',
  'packages/sdk/test/**/*.ts',
  'packages/sdk/release/test/**/*.ts',
  'packages/sdk/quality/test/**/*.ts',
];

async function testFiles(): Promise<string[]> {
  const found: string[] = [];
  for (const area of TEST_AREAS)
    found.push(
      ...(await Array.fromAsync(new Bun.Glob(area).scan({ cwd: repositoryRoot }))),
    );
  return found.filter((file) => !file.includes('node_modules')).sort();
}

/**
 * Every test file except this one, whose samples are the very shapes it refuses: a rule
 * proved against text that does not match it is not proved at all, and the detectors are
 * held honest by their positive and negative controls instead.
 */
async function scannedFiles(): Promise<string[]> {
  return (await testFiles()).filter((file) => file !== THIS_FILE);
}

async function read(file: string): Promise<string> {
  return await Bun.file(path.join(repositoryRoot, file)).text();
}

/** How far after a registry's use a removal still counts as belonging to it. */
const REMOVAL_WINDOW = 300;

/**
 * Whether a file keeps its own list of directories and removes them.
 *
 * A list of strings that is drained (`for … of`, `splice(0)`, `map`) and whose element is
 * handed to `rm`/`rmSync` shortly after is a temporary-root registry whatever the variable
 * is called. A list that is drained without removing its elements (servers to close,
 * processes to kill), or a removal of something that never was in the list, is not.
 */
function handRolledRegistry(source: string): boolean {
  const declarations = source.matchAll(
    /\b(?:const|let)\s+(\w+)\s*(?::\s*(?:string\[\]|Array<string>|Set<string>))?\s*=\s*(?:\[\]|new Set(?:<string>)?\(\))/g,
  );
  for (const [, name] of declarations) {
    if (name === undefined) continue;
    const drained = new RegExp(
      `for\\s*\\(\\s*(?:const|let)\\s+(\\w+)\\s+of\\s+${name}\\b|\\b${name}(?:\\s*\\.splice\\(0\\))?\\s*\\.(?:map|forEach)\\(\\s*(?:async\\s*)?\\(?\\s*(\\w+)`,
      'g',
    );
    for (const use of source.matchAll(drained)) {
      const element = use[1] ?? use[2];
      if (element === undefined) continue;
      const after = source.slice(use.index, use.index + REMOVAL_WINDOW);
      if (new RegExp(`\\brm(?:Sync)?\\([^)]*\\b${element}\\b`).test(after)) return true;
    }
  }
  return false;
}

/**
 * Whether a file makes a directory under a literal system temporary path.
 *
 * `os.tmpdir()` resolves to the run's scratch container (`test/scratch-preload.ts`); a
 * literal `/tmp` opts out of it and the debris lands where nothing sweeps.
 */
function literalTemporaryRoot(source: string): boolean {
  return /\bmkdtemp(?:Sync)?\(\s*(?:(?:path\.)?join\(\s*)?['"`]\/(?:tmp|var\/tmp|dev\/shm)\b/.test(
    source,
  );
}

/** Every `under(<absolute base>, <prefix>)` a file calls, as the directory prefix it creates. */
function absoluteBases(source: string): string[] {
  return [
    ...source.matchAll(/\.under\(\s*(['"])(\/[^'"]*)\1\s*,\s*(['"])([^'"]*)\3\s*\)/g),
  ].map(([, , base, , prefix]) => `${base}/${prefix}`);
}

/** Every call that makes a directory without the helper. */
function rawMakeDirectoryCalls(source: string): number {
  return [...source.matchAll(/\bmkdtemp(?:Sync)?\(/g)].length;
}

/** Whether a file defines a temporary-root helper of its own. */
function definesHelper(source: string): boolean {
  return /\bexport\s+function\s+temporaryRoots\b/.test(source);
}

interface NamedPlace {
  place: string;
  because: string;
}

/**
 * The only absolute places a test may make a directory. The release launcher runs only
 * from a root it recognises by absolute name, so a test of it cannot take the run's
 * scratch container; one more is the directory it must refuse, and three need a place the
 * private temporary directory cannot be: one another user traverses, one on another
 * filesystem, one a traversal test needs. Each is `<base>/<prefix>`.
 */
const ABSOLUTE_ROOTS: readonly NamedPlace[] = [
  {
    place: '/tmp/devkit-document-owner-',
    because:
      'an account without root writes the document there, and the run scratch is closed to it',
  },
  {
    place: '/tmp/devkit-unreadable-',
    because:
      'the proof closes a directory to its own account, and the run stops when it cannot measure its scratch',
  },
  {
    place: '/tmp/devkit-gate-run-',
    because:
      'the whole gate runs its stages as an account without root, which must enter the project, its records and the run scratch under TMPDIR; the run scratch is root-owned 0700',
  },
  {
    place: '/tmp/go-toolchain-ownership-',
    because:
      'another account plants a compiler in a directory open to it, and must traverse the fixture to reach that directory; the run scratch is root-owned 0700',
  },
  {
    place: '/tmp/devkit-places-owner-',
    because:
      'a run started as root hands its compiler places to an account without root, which must traverse the fixture to take one; the run scratch is root-owned 0700',
  },
  {
    place: '/tmp/devkit-wake-owner-',
    because:
      "a wake started as root installs as the tree's owner, an account without root, which must traverse the fixture to reach its tree; the run scratch is root-owned 0700",
  },
  {
    place: '/run/devkit-socket-',
    because:
      'systemd PrivateTmp must reach the isolated socket producer and state outside the run-private temporary mount',
  },
  {
    place: '/run/devkit-probe-runtime-',
    because:
      'a managed unit runs with PrivateTmp=true and sees its own /tmp and /var/tmp, so the runtime root it runs from must lie outside both',
  },
  {
    place: '/run/devkit-probe-release-',
    because:
      'a released unit runs as an account without root from the runtime root the engine makes, which the root-owned 0700 run scratch refuses it',
  },
  {
    place: '/var/cache/devkit-probe-runtimes-',
    because:
      'a confined systemd unit runs with PrivateTmp=true (hiding /tmp and /var/tmp) while /run is mounted noexec, so node-installed Bun binaries require an executable directory outside PrivateTmp',
  },
  {
    place: '/run/devkit-probe-nginx-',
    because:
      "a separate nginx instance's workers run as the web server's account and write their temporary files under the instance's prefix, which the root-owned 0700 run scratch refuses them",
  },
  {
    place: '/run/devkit-warm-socket-',
    because:
      'three generated PrivateTmp units and their isolated producer must share a short native socket path through a batch restart',
  },
  {
    place: '/tmp/devkit-wire-',
    because:
      'the nested run scratch leaves no room for the generation socket within the 103-byte AF_UNIX pathname bound',
  },
  {
    place: '/tmp/stitchdevkit-release-channel-',
    because:
      'the launcher accepts only /tmp/release-* and /tmp/stitchdevkit-release-* roots',
  },
  {
    place: '/tmp/stitchdevkit-release-launcher-',
    because:
      'the launcher accepts only /tmp/release-* and /tmp/stitchdevkit-release-* roots',
  },
  {
    place: '/tmp/stitchdevkit-release-detached-',
    because:
      'the launcher accepts only /tmp/release-* and /tmp/stitchdevkit-release-* roots',
  },
  {
    place: '/tmp/release-contract-',
    because:
      'the launcher accepts only /tmp/release-* and /tmp/stitchdevkit-release-* roots',
  },
  {
    place: '/tmp/devkit-unprivileged-',
    because:
      'the run scratch sits under a root-owned 0700 directory that the account without root it hands the probe to cannot traverse',
  },
  {
    place: '/tmp/devkit-bootstrap-',
    because: 'the directory the launcher must refuse, so it is outside both patterns',
  },
  {
    place: '/tmp/devkit-kernel-lock-uid-',
    because:
      'another user must traverse it, which the run-private temporary directory refuses',
  },
  {
    place: '/dev/shm/devkit-disk-budget-',
    because: 'a second filesystem is the point: the disk budget is counted per device',
  },
  {
    place: '/tmp/devkit-log-writer-search-',
    because:
      'a log writer must search every directory above its log root, which the run-private temporary directory refuses',
  },
  {
    place: '/var/tmp/directory-bytes-',
    because: 'a traversable directory, which the run-private temporary directory is not',
  },
];

/**
 * Raw `mkdtemp` calls that remain, per file, and the only ones allowed.
 *
 * Each is a directory the helper cannot make: one that must sit inside the package it is
 * proven against, because the thing under test reads that package's own configuration or
 * resolves modules from its location (`.quality-fixture-*`, `.semantic-fixture-*`,
 * `.chromium-probe-`); a private build scratch that is published by rename, so removing it
 * with the test would remove what was published (`publish-once`, `compiled-binary`); and the
 * three samples of the rule's own text in `run-scratch.test.ts`. The number only goes down: a
 * file not listed may not call `mkdtemp`, a listed file may not call it more often than
 * recorded, and a file that calls it less often has its entry lowered, so the list always
 * states what is true.
 */
const RAW_MKDTEMP_CALLS: Readonly<Record<string, number>> = {
  'packages/sdk/test/run-scratch.test.ts': 3,
  'packages/sdk/quality/test/policy.test.ts': 2,
  'packages/sdk/quality/test/semantic-policy.test.ts': 3,
  'packages/sdk/release/test/fixtures/compiled-binary.ts': 1,
  'packages/sdk/release/test/fixtures/publish-once.ts': 1,
  'packages/sdk/release/test/probes.test.ts': 1,
};

const SAMPLE_REGISTRY = [
  'const roots: string[] = [];',
  'afterEach(async () => {',
  '  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });',
  '});',
].join('\n');

describe('a test file owns no temporary-root registry of its own', () => {
  test('no file keeps a list of directories and removes it', async () => {
    const offenders: string[] = [];
    for (const file of await scannedFiles()) {
      if (handRolledRegistry(await read(file))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test('the detector sees a registry whatever it is called, and not the helper', () => {
    expect(handRolledRegistry(SAMPLE_REGISTRY)).toBeTrue();
    expect(
      handRolledRegistry(SAMPLE_REGISTRY.replaceAll('roots', 'stagings')),
    ).toBeTrue();
    expect(
      handRolledRegistry(
        'const made: string[] = [];\nafterAll(async () => { await Promise.all(made.map((dir) => rm(dir, { recursive: true }))); });',
      ),
    ).toBeTrue();
    expect(
      handRolledRegistry(
        'const seen = new Set<string>();\nafterEach(() => { for (const dir of seen) rmSync(dir); });',
      ),
    ).toBeTrue();
    /* The negative controls: the helper, and lists that are drained without a removal. */
    expect(handRolledRegistry('const tempRoot = temporaryRoots();')).toBeFalse();
    expect(
      handRolledRegistry('const lines: string[] = [];\nlines.splice(0);'),
    ).toBeFalse();
    expect(
      handRolledRegistry(
        'const servers: string[] = [];\nafterEach(() => { for (const server of servers.splice(0)) server.close(); });',
      ),
    ).toBeFalse();
    expect(
      handRolledRegistry(
        `const names: string[] = [];\nnames.map(String);\n${' '.repeat(REMOVAL_WINDOW)}await rm(somewhereElse);`,
      ),
    ).toBeFalse();
  });

  test('the scan reaches the test files it is about', async () => {
    const files = await testFiles();
    expect(files).toContain(SHARED_HELPER);
    expect(
      files.some((file) => file.startsWith('packages/sdk/release/test/')),
    ).toBeTrue();
    expect(files.some((file) => file.startsWith('packages/sdk/test/'))).toBeTrue();
    expect(
      files.some((file) => file.startsWith('packages/sdk/quality/test/')),
    ).toBeTrue();
    expect(files.length).toBeGreaterThan(500);
  });

  test('the helper is defined once, and registers both lifetimes', async () => {
    const definitions: string[] = [];
    for (const file of await scannedFiles()) {
      if (path.basename(file) === 'temp-root.ts' || definesHelper(await read(file)))
        definitions.push(file);
    }
    expect(definitions).toEqual([SHARED_HELPER]);
    const helper = await read(SHARED_HELPER);
    expect(helper).toContain('afterEach');
    expect(helper).toContain('afterAll');
  });

  test('the detector of a second definition sees one and not a caller', () => {
    expect(
      definesHelper('export function temporaryRoots(): TemporaryRoot {}'),
    ).toBeTrue();
    expect(definesHelper('const tempRoot = temporaryRoots();')).toBeFalse();
  });

  /*
   * A fixture module that calls `temporaryRoots()` at its top level registers its hook
   * when it is first imported. Without `--isolate` every test file shares one module
   * graph, so the hook binds to the first file that imported it and the directories of
   * every later file are never removed.
   */
  test('every runner of the tests isolates the files', async () => {
    const manifests = await Array.fromAsync(
      new Bun.Glob('packages/*/package.json').scan({ cwd: repositoryRoot }),
    );
    expect(manifests.length).toBeGreaterThan(0);
    for (const manifest of manifests) {
      const parsed: unknown = JSON.parse(await read(manifest));
      const scripts =
        parsed !== null && typeof parsed === 'object' && 'scripts' in parsed
          ? parsed.scripts
          : null;
      const testScript =
        scripts !== null && typeof scripts === 'object' && 'test' in scripts
          ? scripts.test
          : null;
      expect([manifest, testScript]).toEqual([manifest, 'bun test --isolate']);
    }
    expect(coverageTestCommand('/coverage')).toContain('--isolate');
    const root: unknown = JSON.parse(await read('package.json'));
    const rootScripts =
      root !== null && typeof root === 'object' && 'scripts' in root
        ? root.scripts
        : null;
    const workspaces =
      rootScripts !== null &&
      typeof rootScripts === 'object' &&
      'test:workspaces' in rootScripts
        ? rootScripts['test:workspaces']
        : null;
    expect(String(workspaces)).toContain('bun test --isolate');
  });
});

describe('a directory is made under the run scratch, or under an absolute place that is named', () => {
  test('no file makes a directory under a literal system temporary path', async () => {
    const offenders: string[] = [];
    for (const file of await scannedFiles()) {
      if (literalTemporaryRoot(await read(file)) && file !== SHARED_HELPER)
        offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test('the detector sees a literal root and not the run scratch', () => {
    expect(literalTemporaryRoot("await mkdtemp('/tmp/devkit-x-')")).toBeTrue();
    expect(literalTemporaryRoot("mkdtempSync('/var/tmp/devkit-x-')")).toBeTrue();
    expect(
      literalTemporaryRoot("await mkdtemp(path.join('/tmp', 'devkit-x-'))"),
    ).toBeTrue();
    expect(literalTemporaryRoot('await mkdtemp(`/dev/shm/devkit-x-`)')).toBeTrue();
    expect(
      literalTemporaryRoot("await mkdtemp(path.join(os.tmpdir(), 'devkit-x-'))"),
    ).toBeFalse();
    expect(literalTemporaryRoot("const stray = '/tmp/example';")).toBeFalse();
    expect(literalTemporaryRoot("await tempRoot('devkit-x-')")).toBeFalse();
  });

  test('an absolute base is taken only for a place that is named', async () => {
    const named = new Set(ABSOLUTE_ROOTS.map((entry) => entry.place));
    const offenders: string[] = [];
    for (const file of await scannedFiles()) {
      for (const place of absoluteBases(await read(file)))
        if (!named.has(place)) offenders.push(`${file}: ${place}`);
    }
    expect(offenders).toEqual([]);
  });

  test('the detector reads the base and the prefix of an absolute place', () => {
    expect(
      absoluteBases("await tempRoot.under('/tmp', 'stitchdevkit-release-x-')"),
    ).toEqual(['/tmp/stitchdevkit-release-x-']);
    expect(absoluteBases("tempRoot.under(directory, 'x-')")).toEqual([]);
    expect(absoluteBases("await tempRoot('stitchdevkit-release-x-')")).toEqual([]);
  });

  test('every named place is still taken by some test, so the list cannot rot', async () => {
    const taken = new Set<string>();
    for (const file of await scannedFiles())
      for (const place of absoluteBases(await read(file))) taken.add(place);
    for (const entry of ABSOLUTE_ROOTS) {
      expect(entry.because.length).toBeGreaterThan(20);
      expect(taken.has(entry.place)).toBeTrue();
    }
  });
});

describe('a raw mkdtemp is a number that only goes down', () => {
  test('no file makes more directories by hand than it did', async () => {
    const counts: Record<string, number> = {};
    for (const file of await scannedFiles()) {
      if (file === SHARED_HELPER) continue;
      const calls = rawMakeDirectoryCalls(await read(file));
      if (calls > 0) counts[file] = calls;
    }
    expect(counts).toEqual({ ...RAW_MKDTEMP_CALLS });
  });

  test('the counter reads calls, not the word', () => {
    expect(
      rawMakeDirectoryCalls(
        "const a = await mkdtemp(path.join(os.tmpdir(), 'x-'));\nconst b = mkdtempSync(dir);",
      ),
    ).toBe(2);
    expect(rawMakeDirectoryCalls("const a = await tempRoot('x-');")).toBe(0);
    expect(
      rawMakeDirectoryCalls(
        "const cache = await acquireRunScratch({ prefix: 'x' });\nafterAll(() => cache.release());",
      ),
    ).toBe(0);
    expect(
      rawMakeDirectoryCalls(
        "const cache = await acquireRunScratch({ prefix: 'x' });\nawait mkdtemp(path.join(cache.root, 'stray-'));",
      ),
    ).toBe(1);
    expect(rawMakeDirectoryCalls('a mkdtemp is mentioned, never called')).toBe(0);
  });
});
