import { expect, test } from 'bun:test';
import { mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  diskGuardRefusal,
  enforceBuildDirectoryQuotas,
  NODE_DISK_GUARD_FILE,
  PROJECT_BUILD_DIRECTORIES_FILE,
  projectBuildDirectoriesOf,
  readNodeBuildDirectories,
} from '../src/node/disk-guard.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;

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
  await enforceBuildDirectoryQuotas({ ...quota, busy: true }, { measure, now });
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest', 'oldest']);
  expect(said).toEqual([
    `→ build directory ${build} holds 3.0 GiB of 2.0 GiB; left as it is, another run of app-alpha holds a place`,
  ]);

  said.length = 0;
  await enforceBuildDirectoryQuotas({ ...quota, busy: false }, { measure, now });
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest']);
  expect(said).toEqual([
    `→ build directory ${build} held 3.0 GiB of 2.0 GiB: removed its 1 oldest entry, 2.0 GiB left`,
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
  await enforceBuildDirectoryQuotas({ ...quota, busy: false }, { measure, now });
  expect((await readdir(build)).sort()).toEqual(['middle', 'newest']);
  expect(said).toEqual([]);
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
    busy: false,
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
      busy: true,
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
