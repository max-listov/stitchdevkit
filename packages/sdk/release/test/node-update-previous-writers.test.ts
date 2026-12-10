import { expect, test } from 'bun:test';
import { copyFile, mkdir, readlink, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import {
  type PreviousWritersOptions,
  readPreviousGenerationWriters,
} from '../src/node/update/previous-writers.ts';
import {
  darwinProcessTable,
  linuxProcessTable,
  type ProcessRecord,
  ProcessTableUnreadable,
} from '../src/node/update/process-table.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

type Node = Awaited<ReturnType<typeof configured>>;

/**
 * A real process whose executable lies in a generation directory, alive until its stdin closes.
 *
 * It was a copy of `/bin/cat`, which stopped being a program on a system whose coreutils are one
 * multi-call binary that picks its utility by the file's name: copied as `engine` it answered
 * `coreutils: unknown program 'engine'` and exited, so no writer was ever there to be found. Bun
 * runs under any name, so it is copied. A hard link was cheaper and changed the node's Bun: a link
 * made and removed moves the inode's ctime, and a test running beside this one that digested that
 * Bun refused with `File changed while hashing`. A test writes only what the run owns, and the
 * inode of the node's runtime is not the run's.
 */
async function startGenerationProcess(libraryRoot: string, version: string) {
  const executable = path.join(libraryRoot, version, 'engine');
  await mkdir(path.dirname(executable), { recursive: true });
  await copyFile(process.execPath, executable);
  const child = spawnUnderTest(
    [executable, '-e', 'for await (const _ of Bun.stdin.stream()) {}'],
    { stdin: 'pipe', stdout: 'ignore' },
  );
  return {
    pid: child.pid,
    exit: async () => {
      child.stdin.end();
      await child.exited;
    },
  };
}

function installer(node: Node) {
  const installed = { count: 0 };
  return {
    installed,
    apply: async ({ version }: { version: string }) => {
      installed.count += 1;
      await mkdir(path.join(node.libraryRoot, version), { recursive: true });
      await rm(path.join(node.libraryRoot, 'current'));
      await symlink(
        path.join(node.libraryRoot, version),
        path.join(node.libraryRoot, 'current'),
      );
      return { ok: true, detail: 'fixture install' };
    },
  };
}

const quick = { drainMs: 200, pollMs: 20 };

const apply = (
  node: Node,
  fixture: ReturnType<typeof installer>,
  writers: PreviousWritersOptions = quick,
) =>
  runNodeUpdate({
    request: { mode: 'apply' },
    targetRoot: node.targetRoot,
    verify: verified,
    apply: fixture.apply,
    previousWriters: writers,
  });

nodeUpdateTest(
  'a live process of the previous generation refuses the switch before anything moves',
  async () => {
    const node = await configured();
    const writer = await startGenerationProcess(node.libraryRoot, '1.0.0');
    try {
      const fixture = installer(node);
      const result = await apply(node, fixture);
      expect(result.status).toBe('failed');
      expect(result.detail).toBe(
        `node-update-previous-writers-alive: pids-${writer.pid}`,
      );
      expect(fixture.installed.count).toBe(0);
      expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(
        path.join(node.libraryRoot, '1.0.0'),
      );
    } finally {
      await writer.exit();
    }
  },
);

nodeUpdateTest(
  'a previous-generation process that exits within the bound lets the switch proceed',
  async () => {
    const node = await configured();
    const writer = await startGenerationProcess(node.libraryRoot, '1.0.0');
    // sleeps: the writer leaves while the updater is already polling for it.
    const leaving = Bun.sleep(100).then(writer.exit);
    const fixture = installer(node);
    const result = await apply(node, fixture, { drainMs: 10_000, pollMs: 20 });
    await leaving;
    expect(result.status).toBe('updated');
    expect(fixture.installed.count).toBe(1);
  },
);

nodeUpdateTest('no previous-generation process passes at once', async () => {
  const node = await configured();
  const fixture = installer(node);
  const result = await apply(node, fixture, { drainMs: 0, pollMs: 20 });
  expect(result.status).toBe('updated');
  expect(fixture.installed.count).toBe(1);
});

nodeUpdateTest('a retry after the refusal installs once the writer is gone', async () => {
  const node = await configured();
  const writer = await startGenerationProcess(node.libraryRoot, '1.0.0');
  const fixture = installer(node);
  const refused = await apply(node, fixture);
  expect(refused.status).toBe('failed');
  await writer.exit();
  const retried = await apply(node, fixture);
  expect(retried.status).toBe('updated');
  const again = await apply(node, fixture);
  expect(again.status).toBe('current');
  expect(fixture.installed.count).toBe(1);
});

nodeUpdateTest(
  'an unreadable process table refuses instead of reporting no writers',
  async () => {
    const node = await configured();
    const fixture = installer(node);
    const result = await apply(node, fixture, {
      ...quick,
      processTable: linuxProcessTable(path.join(node.root, 'no-proc')),
    });
    expect(result.status).toBe('failed');
    expect(result.detail).toBe('node-update-previous-writers-unmeasurable');
    expect(fixture.installed.count).toBe(0);
  },
);

test('the table read from procfs finds a real process of a previous generation and then none', async () => {
  const node = await configured();
  const reader = () =>
    readPreviousGenerationWriters({
      libraryRoot: node.libraryRoot,
      targetVersion: '2.0.0',
      processTable: linuxProcessTable(),
    });
  expect(await reader()).toEqual([]);
  const writer = await startGenerationProcess(node.libraryRoot, '1.0.0');
  expect((await reader()).map((record) => record.pid)).toEqual([writer.pid]);
  await writer.exit();
  expect(await reader()).toEqual([]);
});

test('a process still running from a generation directory that was removed is a writer', async () => {
  const node = await configured();
  const writer = await startGenerationProcess(node.libraryRoot, '0.9.0');
  await rm(path.join(node.libraryRoot, '0.9.0'), { recursive: true });
  try {
    const found = await readPreviousGenerationWriters({
      libraryRoot: node.libraryRoot,
      targetVersion: '2.0.0',
      processTable: linuxProcessTable(),
    });
    expect(found.map((record) => record.pid)).toEqual([writer.pid]);
  } finally {
    await writer.exit();
  }
});

test('the target generation, the updater lineage and the resident service are not writers', async () => {
  const node = await configured();
  const generation = (version: string, name: string) =>
    path.join(node.libraryRoot, version, name);
  const record = (
    pid: number,
    ppid: number,
    executable: string,
    residentService = false,
  ): ProcessRecord => ({
    pid,
    ppid,
    executable,
    argv: [executable],
    commandLine: null,
    residentService,
  });
  const table: ProcessRecord[] = [
    record(10, 1, generation('1.0.0', 'devkit')),
    record(11, 10, generation('1.0.0', 'apps')),
    record(20, 1, generation('1.0.0', 'node-read-service'), true),
    record(21, 20, generation('1.0.0', 'run-child')),
    record(30, 1, generation('2.0.0', 'apps')),
    record(40, 1, '/usr/bin/unrelated'),
    { ...record(50, 1, '/usr/bin/bun'), argv: ['bun', generation('1.0.0', 'script.ts')] },
  ];
  const writers = await readPreviousGenerationWriters({
    libraryRoot: node.libraryRoot,
    targetVersion: '2.0.0',
    processTable: async () => table,
    selfPid: 11,
  });
  expect(writers.map((writer) => writer.pid)).toEqual([21, 50]);
});

test('a process whose executable the reader may not resolve stays in the table and is judged by its command line', async () => {
  const node = await configured();
  const table = await linuxProcessTable()();
  // Run as an unprivileged user, init belongs to another user and its `exe` link is closed.
  const init = table.find((record) => record.pid === 1);
  expect(init).toBeDefined();
  if (process.getuid?.() !== 0) expect(init?.executable).toBeNull();
  const hidden = (argument: string): ProcessRecord => ({
    pid: 7,
    ppid: 1,
    executable: null,
    argv: [argument],
    commandLine: null,
    residentService: false,
  });
  const judge = (argument: string) =>
    readPreviousGenerationWriters({
      libraryRoot: node.libraryRoot,
      targetVersion: '2.0.0',
      processTable: async () => [hidden(argument)],
      selfPid: 99,
    });
  expect(await judge(path.join(node.libraryRoot, '1.0.0', 'engine'))).toHaveLength(1);
  expect(await judge('/usr/bin/unrelated')).toEqual([]);
});

test('a darwin process whose path this user may not search stays in the table as ps reported it', async () => {
  const closed = '/private/var/db/staging/exec/helper.xpc/Contents/MacOS/helper';
  const failing = (code: string) =>
    darwinProcessTable({
      list: async () =>
        `  1     0 /sbin/launchd\n  40     1 ${closed}\n  41     1 bash\n`,
      listArguments: async () => '',
      residentPid: async () => null,
      resolve: async (file) => {
        if (file === closed) throw Object.assign(new Error(code), { code });
        return file;
      },
    });
  for (const code of ['EACCES', 'EPERM', 'ENOENT']) {
    const table = await failing(code)();
    expect(table.map((record) => [record.pid, record.executable])).toEqual([
      [1, '/sbin/launchd'],
      [40, closed],
      [41, null],
    ]);
  }
  /* A failure that is not a closed directory still leaves a table nobody can judge. */
  await expect(failing('EIO')()).rejects.toBeInstanceOf(ProcessTableUnreadable);

  /* Kept as reported, a closed path in a generation the node is leaving is still a writer. */
  const node = await configured();
  const previous = path.join(node.libraryRoot, '1.0.0', 'engine');
  const writers = await readPreviousGenerationWriters({
    libraryRoot: node.libraryRoot,
    targetVersion: '2.0.0',
    processTable: darwinProcessTable({
      list: async () => `  40     1 ${closed}\n  42     1 ${previous}\n`,
      listArguments: async () => '',
      residentPid: async () => null,
      resolve: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    }),
    selfPid: 99,
  });
  expect(writers.map((writer) => writer.pid)).toEqual([42]);
});

test('a darwin interpreter running a file of a previous generation is a writer by its command line', async () => {
  const node = await configured();
  /* macOS keeps the library under a path with spaces, and `ps` joins the arguments with them. */
  const root = path.join(node.libraryRoot, 'Application Support', 'StitchDevKit');
  const generation = (version: string) => path.join(root, version, 'cli.ts');
  const bun = '/opt/homebrew/bin/bun';
  const processes: [number, string][] = [
    [50, `${bun} ${generation('1.0.0')} apps`],
    [51, `${bun} ${generation('2.0.0')} apps`],
    [52, `${bun} --cwd ${path.join(root, '1.0.0')}`],
    [53, `${bun} /elsewhere${generation('1.0.0')}`],
    [54, `${bun} ${path.join(root, 'tmp-1.0.0', 'cli.ts')}`],
  ];
  const writers = await readPreviousGenerationWriters({
    libraryRoot: root,
    targetVersion: '2.0.0',
    processTable: darwinProcessTable({
      list: async () => processes.map(([pid]) => `  ${pid}     1 ${bun}\n`).join(''),
      listArguments: async () =>
        processes.map(([pid, line]) => `  ${pid} ${line}\n`).join(''),
      residentPid: async () => null,
      resolve: async (file) => file,
    }),
    selfPid: 99,
  });
  expect(writers.map((writer) => writer.pid)).toEqual([50, 52]);
  expect(writers[0]?.commandLine).toBe(`${bun} ${generation('1.0.0')} apps`);
});
