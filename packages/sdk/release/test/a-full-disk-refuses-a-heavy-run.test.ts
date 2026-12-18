import { expect, test } from 'bun:test';
import {
  lutimes,
  mkdir,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { latestEntryWriteAge } from '../src/node/build-directory-age.ts';
import {
  diskGuardRefusal,
  enforceBuildDirectoryQuotas,
  NODE_DISK_GUARD_FILE,
  PROJECT_BUILD_DIRECTORIES_FILE,
  type ProjectBuildDirectories,
  projectBuildDirectoriesOf,
  readNodeBuildDirectories,
} from '../src/node/disk-guard.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const BUILD_AGE_MODULE = path.resolve(
  import.meta.dir,
  '../src/node/build-directory-age.ts',
);
const DISK_GUARD_MODULE = path.resolve(import.meta.dir, '../src/node/disk-guard.ts');

/** A project with one declared build directory holding three entries of one GiB each, by the test's measure. */
async function project(): Promise<{
  root: string;
  build: string;
  measure: (paths: readonly string[]) => Promise<Map<string, number>>;
}> {
  const root = await tempRoot('disk-guard-project-');
  const build = path.join(root, 'build');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, PROJECT_BUILD_DIRECTORIES_FILE),
    JSON.stringify({
      schema: 'devkit-build-directories/v1',
      directories: [{ path: 'build', quotaGb: 2 }],
    }),
  );
  for (const [index, name] of ['oldest', 'middle', 'newest'].entries()) {
    await mkdir(path.join(build, name), { recursive: true });
    await writeFile(path.join(build, name, 'object'), name);
    const written = new Date(Date.UTC(2026, 0, 1 + index));
    await utimes(path.join(build, name, 'object'), written, written);
    await utimes(path.join(build, name), written, written);
  }
  return {
    root,
    build,
    measure: async (paths) => new Map(paths.map((entry) => [entry, GIB / 1024])),
  };
}

async function nodePolicy(minFreeGb: number): Promise<string> {
  const policyDirectory = await tempRoot('disk-guard-policy-');
  await writeFile(
    path.join(policyDirectory, NODE_DISK_GUARD_FILE),
    JSON.stringify({ schema: 'node-disk-guard/v1', minFreeGb }),
  );
  return policyDirectory;
}

/*
 * Build directories grow until someone empties them by hand: measured on one machine, 123 GiB in
 * five directories of three projects and 30 GiB free. A project names them; the run that finishes
 * brings each under its quota by removing whole entries, the one written longest ago first.
 */
test('a build directory over its quota loses its oldest entries after the run', async () => {
  const { root, build, measure } = await project();
  const stateRoot = await tempRoot('disk-guard-state-');
  const policyDirectory = await nodePolicy(10);
  const found = await projectBuildDirectoriesOf(path.join(root, 'build', 'newest'));
  if (!found) throw new Error('the declaration was not found from inside the project');
  expect(found.root).toBe(root);
  const said: string[] = [];
  const quota = {
    stateRoot,
    policyDirectory,
    project: 'app-alpha',
    root,
    declared: found.declared,
    report: (line: string) => said.push(line),
  };
  const now = () => new Date('2026-02-01T00:00:00Z');

  /* Another run of the project holds a place: its build is writing there, so nothing goes. */
  await enforceBuildDirectoryQuotas(
    { ...quota, busy: async () => true },
    { measure, now },
  );
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest', 'oldest']);
  expect(said).toEqual([
    `→ build directory ${build} holds 3.0 GiB of 2.0 GiB; left as it is, another run of app-alpha holds a place`,
  ]);

  said.length = 0;
  await enforceBuildDirectoryQuotas(
    { ...quota, busy: async () => false },
    { measure, now },
  );
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest']);
  expect(said).toEqual([
    `→ build directory ${build} held 3.0 GiB of 2.0 GiB: removed its 1 oldest entry (oldest), 2.0 GiB left`,
  ]);
  expect(await readNodeBuildDirectories(stateRoot)).toEqual([
    {
      schema: 'node-build-directories/v1',
      project: 'app-alpha',
      root,
      directories: [
        {
          path: build,
          quotaBytes: 2 * GIB,
          sizeBytes: 2 * GIB,
          measuredAt: '2026-02-01T00:00:00.000Z',
        },
      ],
    },
  ]);

  /* Under the quota nothing is removed and nothing is said. */
  said.length = 0;
  await enforceBuildDirectoryQuotas(
    { ...quota, busy: async () => false },
    { measure, now },
  );
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest']);
  expect(said).toEqual([]);
});

/*
 * A native build keeps its output outside the checkout on purpose (a 19 GiB Rust `target` linked to
 * `~/.cache/<project>-target.noindex`). The declared path is still inside the project; the link it
 * is followed into a directory strictly below a user cache root, and nowhere else: a quota removes
 * whole entries of the directory it acts on.
 */
test('a build directory linked into a user cache is trimmed there, and a link anywhere else is refused untouched', async () => {
  const root = await tempRoot('disk-guard-linked-project-');
  const home = await realpath(await tempRoot('disk-guard-home-'));
  const cache = path.join(home, '.cache');
  const target = path.join(cache, 'app-target.noindex');
  for (const [index, name] of ['oldest', 'middle', 'newest'].entries()) {
    await mkdir(path.join(target, name), { recursive: true });
    const written = new Date(Date.UTC(2026, 0, 1 + index));
    await utimes(path.join(target, name), written, written);
  }
  await mkdir(path.join(root, 'native'), { recursive: true });
  await symlink(target, path.join(root, 'native/target'));
  await symlink(home, path.join(root, 'native/home'));
  await symlink(cache, path.join(root, 'native/cache'));
  const elsewhere = await realpath(await tempRoot('disk-guard-elsewhere-'));
  await mkdir(path.join(elsewhere, 'keep'));
  await symlink(elsewhere, path.join(root, 'native/elsewhere'));
  const said: string[] = [];
  const measure = async (paths: readonly string[]) =>
    new Map(paths.map((entry) => [entry, GIB / 1024]));
  await enforceBuildDirectoryQuotas(
    {
      stateRoot: await tempRoot('disk-guard-linked-state-'),
      policyDirectory: await nodePolicy(10),
      project: 'app-native',
      root,
      declared: {
        schema: 'devkit-build-directories/v1',
        directories: [
          { path: 'native/target', quotaGb: 2 },
          { path: 'native/home', quotaGb: 1 },
          { path: 'native/cache', quotaGb: 1 },
          { path: 'native/elsewhere', quotaGb: 1 },
        ],
      },
      busy: async () => false,
      report: (line) => said.push(line),
    },
    { measure, now: () => new Date('2026-02-01T00:00:00Z'), cacheRoots: [cache] },
  );
  expect((await readdir(target)).sort()).toEqual(['middle', 'newest']);
  expect(said[0]).toBe(
    `→ build directory ${target} held 3.0 GiB of 2.0 GiB: removed its 1 oldest entry (oldest), 2.0 GiB left`,
  );
  expect(said.slice(1).map((line) => line.split(':')[0])).toEqual([
    '→ build-directory-outside-allowed-roots',
    '→ build-directory-outside-allowed-roots',
    '→ build-directory-outside-allowed-roots',
  ]);
  expect(said[1]).toContain(`native/home of ${root} leads to ${home}`);
  expect(said[2]).toContain(`leads to ${cache},`);
  expect(await readdir(home)).toContain('.cache');
  expect(await readdir(elsewhere)).toEqual(['keep']);
});

test('the size the node records is what the directory holds on disk', async () => {
  const { root, build } = await project();
  const stateRoot = await tempRoot('disk-guard-state-');
  await writeFile(path.join(build, 'newest', 'object'), new Uint8Array(3 * 1024 * 1024));
  const found = await projectBuildDirectoriesOf(root);
  if (!found) throw new Error('the declaration was not found');
  await enforceBuildDirectoryQuotas({
    stateRoot,
    policyDirectory: await nodePolicy(1),
    project: 'app-alpha',
    root,
    declared: found.declared,
    busy: async () => false,
    report: () => {},
  });
  const [record] = await readNodeBuildDirectories(stateRoot);
  const size = record?.directories[0]?.sizeBytes ?? 0;
  expect(size).toBeGreaterThanOrEqual(3 * 1024 * 1024);
  expect(size).toBeLessThan(4 * 1024 * 1024);
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest', 'oldest']);
});

test('a node below its free-space threshold refuses the run and names the build directories by project', async () => {
  const { root, build, measure } = await project();
  const stateRoot = await tempRoot('disk-guard-state-');
  const policyDirectory = await nodePolicy(50);
  const found = await projectBuildDirectoriesOf(root);
  if (!found) throw new Error('the declaration was not found');
  const where = { policyDirectory, stateRoot, directory: root };

  /* Above the threshold: admitted. */
  expect(await diskGuardRefusal(where, { freeBytes: async () => 50 * GIB })).toBeNull();
  /* Below it, with nothing declared on the node yet. */
  expect(await diskGuardRefusal(where, { freeBytes: async () => 30 * GIB })).toBe(
    `run-disk-guard-refused: 30.0 GiB free on the filesystem of ${root}, and this node starts a heavy run with 50 GiB or more (${path.join(policyDirectory, NODE_DISK_GUARD_FILE)}). No project on this node has declared build directories (${PROJECT_BUILD_DIRECTORIES_FILE}).`,
  );
  await enforceBuildDirectoryQuotas(
    {
      stateRoot,
      policyDirectory,
      project: 'app-alpha',
      root,
      declared: found.declared,
      busy: async () => true,
      report: () => {},
    },
    { measure, now: () => new Date('2026-02-01T00:00:00Z') },
  );
  expect(await diskGuardRefusal(where, { freeBytes: async () => 30 * GIB })).toBe(
    `run-disk-guard-refused: 30.0 GiB free on the filesystem of ${root}, and this node starts a heavy run with 50 GiB or more (${path.join(policyDirectory, NODE_DISK_GUARD_FILE)}). Build directories by project, largest first: app-alpha ${build} 3.0 GiB at 2026-02-01T00:00:00.000Z.`,
  );
  /* A checkout that was removed is no longer named: its record goes with it. */
  await rm(root, { recursive: true });
  expect(await diskGuardRefusal(where, { freeBytes: async () => 30 * GIB })).toContain(
    'No project on this node has declared build directories',
  );
  expect(await readNodeBuildDirectories(stateRoot)).toEqual([]);
  /* A node that declares no threshold refuses nothing. */
  expect(
    await diskGuardRefusal(
      { ...where, policyDirectory: await tempRoot('disk-guard-none-') },
      { freeBytes: async () => 0 },
    ),
  ).toBeNull();
});

test('the run is refused before it stands in the line, and measured while it still holds its place', async () => {
  const order: string[] = [];
  const refused = await withNodeRunPlace({
    label: 'suite',
    inside: async () => 'inside',
    unmanaged: async () => 'unmanaged',
    granted: async () => 'granted',
    deps: {
      held: () => null,
      disk: {
        refusal: async () => 'run-disk-guard-refused: …',
        afterRun: async () => {},
      },
      take: async () => {
        throw new Error('stood in the line on a full disk');
      },
    },
  });
  expect(refused).toEqual({ status: 'refused', message: 'run-disk-guard-refused: …' });

  const done = await withNodeRunPlace({
    label: 'suite',
    report: () => {},
    inside: async () => 'inside',
    unmanaged: async () => 'unmanaged',
    granted: async () => {
      order.push('work');
      return 'granted';
    },
    deps: {
      held: () => null,
      interrupts: { on: () => {}, off: () => {} },
      disk: {
        refusal: async () => null,
        afterRun: async () => {
          order.push('measured');
        },
      },
      take: async () => ({
        status: 'granted',
        held: null,
        wrapper: [],
        memoryMb: null,
        release: async () => {
          order.push('released');
        },
      }),
    },
  });
  expect(done).toEqual({ status: 'done', value: 'granted' });
  expect(order).toEqual(['work', 'measured', 'released']);
});

test('a run gives back what its dead runs left before a full disk refuses it, and is refused only if that was not enough', async () => {
  const lines: string[] = [];
  let free = 3;
  let reclaims = 0;
  const run = (reclaimed: number | null) =>
    withNodeRunPlace({
      label: 'suite',
      report: (line) => lines.push(line),
      reclaim: async () => {
        reclaims += 1;
        if (reclaimed === null) return null;
        free += reclaimed;
        return `swept 1 scratch directory of dead runs, ${reclaimed} GiB of tree`;
      },
      inside: async () => 'inside',
      unmanaged: async () => 'unmanaged',
      granted: async () => 'granted',
      deps: {
        held: () => null,
        interrupts: { on: () => {}, off: () => {} },
        disk: {
          refusal: async () =>
            free >= 5 ? null : `run-disk-guard-refused: ${free} GiB free`,
          afterRun: async () => {},
        },
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          release: async () => {},
        }),
      },
    });

  expect(await run(null)).toEqual({
    status: 'refused',
    message: 'run-disk-guard-refused: 3 GiB free',
  });
  expect(reclaims).toBe(1);
  expect(await run(1)).toEqual({
    status: 'refused',
    message: 'run-disk-guard-refused: 4 GiB free',
  });
  expect(await run(3)).toEqual({ status: 'done', value: 'granted' });
  expect(reclaims).toBe(3);
  expect(lines.filter((line) => line.startsWith('→ swept'))).toEqual([
    '→ swept 1 scratch directory of dead runs, 1 GiB of tree',
    '→ swept 1 scratch directory of dead runs, 3 GiB of tree',
  ]);
  // A disk with room never asks for anything back.
  expect(await run(3)).toEqual({ status: 'done', value: 'granted' });
  expect(reclaims).toBe(3);
});

test('a stale top-level build directory with a fresh nested file or subdir survives quota eviction', async () => {
  const root = await tempRoot('disk-guard-subtree-');
  const build = path.join(root, 'DerivedData');
  const buildEntry = path.join(build, 'Build');
  const nestedProduct = path.join(buildEntry, 'Products/Release/App.app/App');
  const indexEntry = path.join(build, 'Index.noindex');
  const indexFile = path.join(indexEntry, 'DataStore/store.db');
  const packagesEntry = path.join(build, 'SourcePackages');
  const packagesSubdir = path.join(packagesEntry, 'checkouts/fresh-empty');

  await mkdir(path.dirname(nestedProduct), { recursive: true });
  await writeFile(nestedProduct, 'fresh-binary');
  await mkdir(path.dirname(indexFile), { recursive: true });
  await writeFile(indexFile, 'old-index');
  await mkdir(packagesSubdir, { recursive: true });

  const ancient = new Date(Date.UTC(2026, 0, 1));
  const olderIndex = new Date(Date.UTC(2026, 0, 3));
  const midPackages = new Date(Date.UTC(2026, 0, 5));
  const freshProduct = new Date(Date.UTC(2026, 0, 10));

  await utimes(nestedProduct, freshProduct, freshProduct);
  await utimes(path.dirname(nestedProduct), ancient, ancient);
  await utimes(path.join(buildEntry, 'Products/Release'), ancient, ancient);
  await utimes(path.join(buildEntry, 'Products'), ancient, ancient);
  await utimes(buildEntry, ancient, ancient);

  await utimes(indexFile, olderIndex, olderIndex);
  await utimes(path.dirname(indexFile), olderIndex, olderIndex);
  await utimes(indexEntry, olderIndex, olderIndex);

  await utimes(packagesSubdir, midPackages, midPackages);
  await utimes(path.dirname(packagesSubdir), ancient, ancient);
  await utimes(packagesEntry, ancient, ancient);

  const said: string[] = [];
  const measure = async (paths: readonly string[]) =>
    new Map(paths.map((entry) => [entry, GIB / 1024]));

  await enforceBuildDirectoryQuotas(
    {
      stateRoot: await tempRoot('disk-guard-subtree-state-'),
      policyDirectory: await nodePolicy(10),
      project: 'app-ios',
      root,
      declared: {
        schema: 'devkit-build-directories/v1',
        directories: [{ path: 'DerivedData', quotaGb: 2 }],
      },
      busy: async () => false,
      report: (line) => said.push(line),
    },
    { measure, now: () => new Date('2026-02-01T00:00:00Z') },
  );

  expect((await readdir(build)).sort()).toEqual(['Build', 'SourcePackages']);
  expect(await Bun.file(nestedProduct).text()).toBe('fresh-binary');
  expect(said).toEqual([
    `→ build directory ${build} held 3.0 GiB of 2.0 GiB: removed its 1 oldest entry (Index.noindex), 2.0 GiB left`,
  ]);
});

test('subtree age walk never follows symlinks, survives symlink cycles and dangling links, and handles top-level files', async () => {
  const root = await tempRoot('disk-guard-symlinks-');
  const external = await tempRoot('disk-guard-external-');
  const externalFile = path.join(external, 'fresh.txt');
  const externalDir = path.join(external, 'fresh-dir');
  await writeFile(externalFile, 'external-fresh');
  await mkdir(externalDir, { recursive: true });
  await writeFile(path.join(externalDir, 'nested'), 'fresh');

  const ancient = new Date(Date.UTC(2026, 0, 1));
  const mid = new Date(Date.UTC(2026, 0, 5));
  const fresh = new Date(Date.UTC(2026, 0, 20));
  await utimes(externalFile, fresh, fresh);
  await utimes(path.join(externalDir, 'nested'), fresh, fresh);
  await utimes(externalDir, fresh, fresh);

  const build = path.join(root, 'build');
  const staleWithLinks = path.join(build, 'stale-with-links');
  const newerCache = path.join(build, 'newer-cache');
  const topFile = path.join(build, 'top-file.bin');
  const topLink = path.join(build, 'top-link');
  await mkdir(staleWithLinks, { recursive: true });
  await mkdir(newerCache, { recursive: true });

  const fileLink = path.join(staleWithLinks, 'to-file');
  const dirLink = path.join(staleWithLinks, 'to-dir');
  const cycleLink = path.join(staleWithLinks, 'cycle');
  const brokenLink = path.join(staleWithLinks, 'dangling');
  await symlink(externalFile, fileLink);
  await symlink(externalDir, dirLink);
  await symlink('..', cycleLink);
  await symlink(absentPath(root, 'target', 'path'), brokenLink);
  for (const link of [fileLink, dirLink, cycleLink, brokenLink]) {
    await lutimes(link, ancient, ancient);
  }
  await utimes(staleWithLinks, ancient, ancient);

  await writeFile(path.join(newerCache, 'artifact'), 'cached');
  await utimes(path.join(newerCache, 'artifact'), mid, mid);
  await utimes(newerCache, mid, mid);

  await writeFile(topFile, 'raw');
  await utimes(topFile, fresh, fresh);
  await symlink(externalDir, topLink);
  await lutimes(topLink, mid, mid);

  expect(await latestEntryWriteAge(topFile)).toEqual({
    status: 'measured',
    writtenMs: fresh.getTime(),
  });
  expect(await latestEntryWriteAge(topLink)).toEqual({
    status: 'measured',
    writtenMs: mid.getTime(),
  });
  expect(await latestEntryWriteAge(staleWithLinks)).toEqual({
    status: 'measured',
    writtenMs: ancient.getTime(),
  });
  expect(await latestEntryWriteAge(absentPath(build, 'absent-entry'))).toEqual({
    status: 'absent',
  });

  const said: string[] = [];
  const measure = async (paths: readonly string[]) =>
    new Map(paths.map((entry) => [entry, GIB / 1024]));

  await enforceBuildDirectoryQuotas(
    {
      stateRoot: await tempRoot('disk-guard-symlinks-state-'),
      policyDirectory: await nodePolicy(10),
      project: 'app-links',
      root,
      declared: {
        schema: 'devkit-build-directories/v1',
        directories: [{ path: 'build', quotaGb: 3 }],
      },
      busy: async () => false,
      report: (line) => said.push(line),
    },
    { measure, now: () => new Date('2026-02-01T00:00:00Z') },
  );

  expect((await readdir(build)).sort()).toEqual([
    'newer-cache',
    'top-file.bin',
    'top-link',
  ]);
  expect(await Bun.file(externalFile).text()).toBe('external-fresh');
  expect(await Bun.file(path.join(externalDir, 'nested')).text()).toBe('fresh');
  expect(said).toEqual([
    `→ build directory ${build} held 4.0 GiB of 3.0 GiB: removed its 1 oldest entry (stale-with-links), 3.0 GiB left`,
  ]);
});

test('quota report bounds long removal lists, fails closed on scan budget overflow, and accounts for absent or unreadable entries', async () => {
  const root = await tempRoot('disk-guard-edge-');
  const build = path.join(root, 'cache');
  await mkdir(build, { recursive: true });
  for (let index = 1; index <= 10; index += 1) {
    const name = `entry-${String(index).padStart(2, '0')}`;
    const entryDir = path.join(build, name);
    await mkdir(entryDir, { recursive: true });
    const written = new Date(Date.UTC(2026, 0, index));
    if (index <= 3) {
      await writeFile(path.join(entryDir, 'nested-a'), name);
      await writeFile(path.join(entryDir, 'nested-b'), name);
      await utimes(path.join(entryDir, 'nested-a'), written, written);
      await utimes(path.join(entryDir, 'nested-b'), written, written);
    }
    await utimes(entryDir, written, written);
  }
  const measure = async (paths: readonly string[]) =>
    new Map(paths.map((entry) => [entry, GIB / 1024]));
  const declared: ProjectBuildDirectories = {
    schema: 'devkit-build-directories/v1',
    directories: [{ path: 'cache', quotaGb: 1 }],
  };
  const baseInput = {
    stateRoot: await tempRoot('disk-guard-edge-state-'),
    policyDirectory: await nodePolicy(10),
    project: 'app-edge',
    root,
    declared,
    busy: async () => false,
  };

  /* Immediate pre-stat deadline hit returns budget-exceeded with null observedWrittenMs. */
  expect(
    await latestEntryWriteAge(path.join(build, 'entry-01'), {
      deadlineMs: 100,
      clock: () => 100,
    }),
  ).toEqual({ status: 'budget-exceeded', observedWrittenMs: null });

  /*
   * Budget overflow AFTER earlier entries finished measuring into `byAge` (with slice yields)
   * fails closed for the entire directory so measured entries are never evicted ahead of
   * unscanned older ones.
   */
  const budgetSaid: string[] = [];
  let measuredCount = 0;
  let tick = 0;
  const budgetClock = () => {
    tick += 5_000;
    return tick;
  };
  await enforceBuildDirectoryQuotas(
    { ...baseInput, report: (line) => budgetSaid.push(line) },
    {
      measure,
      clock: budgetClock,
      entryWriteAge: async (entry, options) => {
        const result = await latestEntryWriteAge(entry, {
          ...options,
          entriesPerTurn: 1,
        });
        if (result.status === 'measured') measuredCount += 1;
        return result;
      },
      now: () => new Date('2026-02-01T00:00:00Z'),
    },
  );
  expect(measuredCount).toBeGreaterThanOrEqual(2);
  expect((await readdir(build)).length).toBe(10);
  expect(budgetSaid).toEqual([
    `→ build directory ${build} holds 10.0 GiB of 1.0 GiB; left as it is, scanning entry ages exceeded its time budget`,
  ]);

  /* Concurrent absent entries subtract from running size and stop scanning once under quota. */
  const absentSaid: string[] = [];
  let absentCalls = 0;
  await enforceBuildDirectoryQuotas(
    { ...baseInput, report: (line) => absentSaid.push(line) },
    {
      measure,
      entryWriteAge: async () => {
        absentCalls += 1;
        return { status: 'absent' };
      },
      now: () => new Date('2026-02-01T00:00:00Z'),
    },
  );
  expect(absentCalls).toBe(9);
  expect((await readdir(build)).length).toBe(10);
  expect(absentSaid).toEqual([]);

  /* Unmeasured / 0-KiB entries are skipped; if still over quota, reports no entries aged. */
  const unagedSaid: string[] = [];
  await enforceBuildDirectoryQuotas(
    { ...baseInput, report: (line) => unagedSaid.push(line) },
    {
      measure: async (paths) =>
        new Map([
          [path.join(build, 'phantom'), 2 * (GIB / 1024)],
          ...paths.map((entry): [string, number] => [entry, 0]),
        ]),
      now: () => new Date('2026-02-01T00:00:00Z'),
    },
  );
  expect((await readdir(build)).length).toBe(10);
  expect(unagedSaid).toEqual([
    `→ build directory ${build} holds 2.0 GiB of 1.0 GiB; left as it is, no entries could be aged for removal`,
  ]);

  /* All entries unreadable: nothing removed, reports deterministically sorted names. */
  const unreadableSaid: string[] = [];
  await enforceBuildDirectoryQuotas(
    { ...baseInput, report: (line) => unreadableSaid.push(line) },
    {
      measure,
      entryWriteAge: async (entry) => ({
        status: 'unreadable',
        path: entry,
        cause: new Error('EACCES'),
        observedWrittenMs: null,
      }),
      now: () => new Date('2026-02-01T00:00:00Z'),
    },
  );
  expect((await readdir(build)).length).toBe(10);
  expect(unreadableSaid).toEqual([
    `→ build directory ${build} holds 10.0 GiB of 1.0 GiB; left as it is, 10 entries could not be read (entry-01, entry-02, entry-03, entry-04, entry-05, entry-06, entry-07, entry-08, +2 more)`,
  ]);

  /* Mixed readable + unreadable entries: evicts oldest readable, leaves unreadable untouched and named. */
  const mixedSaid: string[] = [];
  await enforceBuildDirectoryQuotas(
    {
      ...baseInput,
      declared: {
        schema: 'devkit-build-directories/v1',
        directories: [{ path: 'cache', quotaGb: 9 }],
      },
      report: (line) => mixedSaid.push(line),
    },
    {
      measure,
      entryWriteAge: async (entry, options) =>
        path.basename(entry) === 'entry-01'
          ? {
              status: 'unreadable',
              path: entry,
              cause: new Error('EACCES'),
              observedWrittenMs: null,
            }
          : latestEntryWriteAge(entry, options),
      now: () => new Date('2026-02-01T00:00:00Z'),
    },
  );
  expect(mixedSaid).toEqual([
    `→ build directory ${build} held 10.0 GiB of 9.0 GiB: removed its 1 oldest entry (entry-02), left 1 unreadable entry untouched (entry-01), 9.0 GiB left`,
  ]);

  /* Removing 9 oldest entries (leaving entry-10) bounds the named list at 8 with "+1 more". */
  await mkdir(path.join(build, 'entry-02'), { recursive: true });
  const restoreOld = new Date(Date.UTC(2026, 0, 2));
  await utimes(path.join(build, 'entry-02'), restoreOld, restoreOld);
  const manySaid: string[] = [];
  await enforceBuildDirectoryQuotas(
    { ...baseInput, report: (line) => manySaid.push(line) },
    { measure, now: () => new Date('2026-02-01T00:00:00Z') },
  );
  expect(await readdir(build)).toEqual(['entry-10']);
  expect(manySaid).toEqual([
    `→ build directory ${build} held 10.0 GiB of 1.0 GiB: removed its 9 oldest entries (entry-01, entry-02, entry-03, entry-04, entry-05, entry-06, entry-07, entry-08, +1 more), 1.0 GiB left`,
  ]);
});

/* Root reads past every directory mode, so unreadable-subtree handling is proved under an unprivileged account. */
test('an unreadable nested directory is skipped untouched while genuinely older readable entries are evicted', async () => {
  const answer = await runUnprivileged(
    [
      "import { chmod, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      `import { latestEntryWriteAge } from ${JSON.stringify(BUILD_AGE_MODULE)};`,
      `import { enforceBuildDirectoryQuotas, NODE_DISK_GUARD_FILE } from ${JSON.stringify(DISK_GUARD_MODULE)};`,
      'const GIB = 1024 ** 3;',
      "const root = path.join(os.tmpdir(), 'project');",
      "const stateRoot = path.join(os.tmpdir(), 'state');",
      "const policyDirectory = path.join(os.tmpdir(), 'policy');",
      "const build = path.join(root, 'DerivedData');",
      "const lockedEntry = path.join(build, 'LockedBuild');",
      "const lockedSubdir = path.join(lockedEntry, 'secret');",
      "const oldEntry = path.join(build, 'OldIndex');",
      "const freshEntry = path.join(build, 'FreshCache');",
      'await mkdir(lockedSubdir, { recursive: true });',
      'await mkdir(oldEntry, { recursive: true });',
      'await mkdir(freshEntry, { recursive: true });',
      'await mkdir(policyDirectory, { recursive: true });',
      "await writeFile(path.join(policyDirectory, NODE_DISK_GUARD_FILE), JSON.stringify({ schema: 'node-disk-guard/v1', minFreeGb: 10 }));",
      "await writeFile(path.join(lockedSubdir, 'artifact'), 'live');",
      "await writeFile(path.join(oldEntry, 'data'), 'old');",
      "await writeFile(path.join(freshEntry, 'data'), 'fresh');",
      'const ancient = new Date(Date.UTC(2026, 0, 1));',
      'const old = new Date(Date.UTC(2026, 0, 2));',
      'const fresh = new Date(Date.UTC(2026, 0, 10));',
      "await utimes(path.join(oldEntry, 'data'), old, old);",
      'await utimes(oldEntry, old, old);',
      "await utimes(path.join(freshEntry, 'data'), fresh, fresh);",
      'await utimes(freshEntry, fresh, fresh);',
      'await utimes(lockedSubdir, ancient, ancient);',
      'await utimes(lockedEntry, ancient, ancient);',
      'await chmod(lockedSubdir, 0o000);',
      'try {',
      '  const lockedAge = await latestEntryWriteAge(lockedEntry);',
      '  const said = [];',
      '  await enforceBuildDirectoryQuotas({',
      '    stateRoot,',
      '    policyDirectory,',
      "    project: 'app-unreadable',",
      '    root,',
      "    declared: { schema: 'devkit-build-directories/v1', directories: [{ path: 'DerivedData', quotaGb: 2 }] },",
      '    busy: async () => false,',
      '    report: (line) => said.push(line),',
      '  }, {',
      '    measure: async (paths) => new Map(paths.map((entry) => [entry, GIB / 1024])),',
      "    now: () => new Date('2026-02-01T00:00:00Z'),",
      '  });',
      '  const remaining = (await readdir(build)).sort();',
      '  console.log(JSON.stringify({ lockedStatus: lockedAge.status, remaining, said }));',
      '} finally {',
      '  await chmod(lockedSubdir, 0o700);',
      '}',
    ].join('\n'),
  );

  expect(answer).toMatchObject({
    lockedStatus: 'unreadable',
    remaining: ['FreshCache', 'LockedBuild'],
  });
  const lines =
    typeof answer === 'object' && answer !== null && 'said' in answer
      ? Reflect.get(answer, 'said')
      : [];
  expect(lines).toEqual([
    expect.stringContaining(
      'removed its 1 oldest entry (OldIndex), left 1 unreadable entry untouched (LockedBuild), 2.0 GiB left',
    ),
  ]);
}, 60_000);
