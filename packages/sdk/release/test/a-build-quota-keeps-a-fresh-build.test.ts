import { expect, test } from 'bun:test';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { FRESH_BUILD_ENTRY_MS } from '../src/node/build-directory-trim.ts';
import {
  enforceBuildDirectoryQuotas,
  NODE_DISK_GUARD_FILE,
  type ProjectBuildDirectories,
} from '../src/node/disk-guard.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const NOW = new Date('2026-12-08T12:00:00Z');
const declared: ProjectBuildDirectories = {
  schema: 'devkit-build-directories/v1',
  directories: [{ path: 'build', quotaGb: 2 }],
};

/** A build directory whose entries were last written at the given times, each `gib` large by the test's measure. */
async function buildDirectory(entries: Record<string, { writtenAt: Date; gib: number }>) {
  const root = await tempRoot('fresh-build-project-');
  const build = path.join(root, 'build');
  const sizes = new Map<string, number>();
  for (const [name, { writtenAt, gib }] of Object.entries(entries)) {
    await mkdir(path.join(build, name), { recursive: true });
    await writeFile(path.join(build, name, 'object'), name);
    await utimes(path.join(build, name, 'object'), writtenAt, writtenAt);
    await utimes(path.join(build, name), writtenAt, writtenAt);
    sizes.set(path.join(build, name), (gib * GIB) / 1024);
  }
  const policyDirectory = await tempRoot('fresh-build-policy-');
  await writeFile(
    path.join(policyDirectory, NODE_DISK_GUARD_FILE),
    JSON.stringify({ schema: 'node-disk-guard/v1', minFreeGb: 1 }),
  );
  return {
    root,
    build,
    policyDirectory,
    stateRoot: await tempRoot('fresh-build-state-'),
    measure: async (paths: readonly string[]) =>
      new Map(paths.map((entry) => [entry, sizes.get(entry) ?? 0])),
  };
}

const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

test('the build a run just made is kept even when it alone is over the quota, and the overflow is said', async () => {
  const f = await buildDirectory({
    'just-built': { writtenAt: minutesBefore(2), gib: 3 },
    'last-week': { writtenAt: minutesBefore(7 * 24 * 60), gib: 1 },
  });
  const said: string[] = [];
  await enforceBuildDirectoryQuotas(
    {
      stateRoot: f.stateRoot,
      policyDirectory: f.policyDirectory,
      project: 'app-alpha',
      root: f.root,
      declared,
      busy: async () => false,
      report: (line) => said.push(line),
    },
    { measure: f.measure, now: () => NOW },
  );
  /* The old entry goes; the fresh one stays, and the directory is said to be over its quota. */
  expect((await readdir(f.build)).sort()).toEqual(['just-built']);
  expect(said).toEqual([
    `→ build directory ${f.build} held 4.0 GiB of 2.0 GiB: removed its 1 oldest entry (last-week), 3.0 GiB left; still over its quota: 1 entry written in the last ${FRESH_BUILD_ENTRY_MS / 60_000} min kept (just-built)`,
  ]);
});

test('an entry older than the fresh window is still removed', async () => {
  const f = await buildDirectory({
    'an-hour-ago': {
      writtenAt: minutesBefore(FRESH_BUILD_ENTRY_MS / 60_000 + 1),
      gib: 3,
    },
  });
  await enforceBuildDirectoryQuotas(
    {
      stateRoot: f.stateRoot,
      policyDirectory: f.policyDirectory,
      project: 'app-alpha',
      root: f.root,
      declared,
      busy: async () => false,
      report: () => {},
    },
    { measure: f.measure, now: () => NOW },
  );
  expect(await readdir(f.build)).toEqual([]);
});

test('a run of the project that takes a place while the directory is scanned stops the removal', async () => {
  const f = await buildDirectory({
    oldest: { writtenAt: minutesBefore(3 * 24 * 60), gib: 1 },
    older: { writtenAt: minutesBefore(2 * 24 * 60), gib: 1 },
    old: { writtenAt: minutesBefore(24 * 60), gib: 1 },
  });
  /* Free when the run measures the directory, held by the time it would remove the first entry. */
  let asked = 0;
  const said: string[] = [];
  await enforceBuildDirectoryQuotas(
    {
      stateRoot: f.stateRoot,
      policyDirectory: f.policyDirectory,
      project: 'app-alpha',
      root: f.root,
      declared,
      busy: async () => {
        asked += 1;
        return asked > 1;
      },
      report: (line) => said.push(line),
    },
    { measure: f.measure, now: () => NOW },
  );
  expect((await readdir(f.build)).sort()).toEqual(['old', 'older', 'oldest']);
  expect(said).toEqual([
    `→ build directory ${f.build} holds 3.0 GiB of 2.0 GiB; left as it is, another run of app-alpha took a place while it was trimmed`,
  ]);
});
