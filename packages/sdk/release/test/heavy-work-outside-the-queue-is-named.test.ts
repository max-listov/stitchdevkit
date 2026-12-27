import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { OutsideQueuePolicy } from '../src/node/settings/contract.ts';
import { describeOutsideQueue, measureOutsideQueue } from '../src/run/outside-queue.ts';

const tempRoot = temporaryRoots();
const policy: OutsideQueuePolicy = {
  cpuPercent: 150,
  windowSeconds: 2,
};
const run = 'dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope';
const session = 'system.slice/agent-session.scope';
const editor = 'user.slice/user-0.slice/session-1.scope';
const build = 'devkitbuild0123456789abcdef.slice/build.scope';

/** A kernel's view of four cgroups: a run in the queue, a build it opened, and two outside it. */
async function node() {
  const root = await tempRoot('outside-queue-');
  const cgroupRoot = path.join(root, 'cgroup');
  const procRoot = path.join(root, 'proc');
  const cgroups: Record<string, number[]> = {
    [run]: [10],
    [build]: [11],
    [session]: [20, 21],
    [editor]: [30],
  };
  for (const [cgroup, pids] of Object.entries(cgroups)) {
    await mkdir(path.join(cgroupRoot, cgroup), { recursive: true });
    await writeFile(
      path.join(cgroupRoot, cgroup, 'cgroup.procs'),
      `${pids.join('\n')}\n`,
    );
    await writeFile(
      path.join(cgroupRoot, cgroup, 'memory.current'),
      `${512 * 1024 ** 2}\n`,
    );
  }
  const commands: Record<number, string> = {
    10: 'bun test',
    11: 'bun build',
    20: 'bun test --rerun-each 30 x.test.ts',
    21: 'claude',
    30: 'node lsp',
  };
  /* usage of each cgroup and ticks of each process, in seconds of CPU so far. */
  const account = async (
    seconds: Record<string, number>,
    ticks: Record<number, number>,
  ) => {
    for (const [cgroup, used] of Object.entries(seconds))
      await writeFile(
        path.join(cgroupRoot, cgroup, 'cpu.stat'),
        `usage_usec ${used * 1_000_000}\nuser_usec 0\n`,
      );
    for (const [pid, command] of Object.entries(commands)) {
      await mkdir(path.join(procRoot, pid), { recursive: true });
      const fields = Array.from({ length: 50 }, () => '0');
      fields[11] = String(ticks[Number(pid)] ?? 0);
      await writeFile(
        path.join(procRoot, pid, 'stat'),
        `${pid} (a (b) c) S ${fields.slice(1).join(' ')}`,
      );
      await writeFile(
        path.join(procRoot, pid, 'cmdline'),
        `${command.split(' ').join('\0')}\0`,
      );
    }
  };
  await account({ [run]: 0, [build]: 0, [session]: 0, [editor]: 0 }, {});
  return {
    cgroupRoot,
    procRoot,
    /* Over the window: the run and its build take 12 cores, the session 4, the editor half of one. */
    window: () =>
      account(
        { [run]: 24, [build]: 24, [session]: 8, [editor]: 1 },
        { 10: 2400, 11: 2400, 20: 700, 21: 100, 30: 100 },
      ),
  };
}

test('heavy work outside the queue is named with its processes; runs and their builds are not', async () => {
  const kernel = await node();
  const found = await measureOutsideQueue({
    policy,
    slice: 'dev-workload.slice',
    cgroupRoot: kernel.cgroupRoot,
    procRoot: kernel.procRoot,
    wait: kernel.window,
  });
  expect(found).toEqual([
    {
      cgroup: session,
      build: null,
      cpuPercent: 400,
      memoryBytes: 512 * 1024 ** 2,
      processes: [
        { pid: 20, cpuPercent: 350, command: 'bun test --rerun-each 30 x.test.ts' },
        { pid: 21, cpuPercent: 50, command: 'claude' },
      ],
    },
  ]);
  const [entry] = found;
  if (!entry) throw new Error('the session was not named');
  expect(
    describeOutsideQueue([
      { project: 'example', directory: '/srv/example', ...entry },
      { project: null, directory: null, ...entry },
    ]),
  ).toEqual([
    `example: ${session}: 400% CPU, 512 MiB — 20 350% bun test --rerun-each 30 x.test.ts; 21 50% claude`,
    `${session}: 400% CPU, 512 MiB — 20 350% bun test --rerun-each 30 x.test.ts; 21 50% claude`,
  ]);
});

test('a node that declares memory names a cgroup that holds it, however idle', async () => {
  const kernel = await node();
  const found = await measureOutsideQueue({
    policy: { ...policy, cpuPercent: 1000, memoryMb: 512 },
    slice: 'dev-workload.slice',
    cgroupRoot: kernel.cgroupRoot,
    procRoot: kernel.procRoot,
    wait: kernel.window,
  });
  expect(found.map((entry) => entry.cgroup)).toEqual([session, editor]);
});

test('a cgroup the node declares exempt is not named, however busy', async () => {
  const kernel = await node();
  const found = await measureOutsideQueue({
    policy: { ...policy, exemptCgroups: ['system.slice'] },
    slice: 'dev-workload.slice',
    cgroupRoot: kernel.cgroupRoot,
    procRoot: kernel.procRoot,
    wait: kernel.window,
  });
  expect(found).toEqual([]);
});

/** A cgroupfs read that fails with `code` for one file, the way the kernel answers for a cgroup it removed. */
function failingFor(file: string, code: string) {
  return async (read: string) => {
    if (read.endsWith(file))
      throw Object.assign(new Error(`${code}: cgroup file read failed, read '${read}'`), {
        code,
      });
    return readFile(read, 'utf8');
  };
}

test('a cgroup removed between listing it and reading it is passed over, not a failed run', async () => {
  /* Each measurement is of a fresh node: the window accounts its CPU once. */
  const measure = async (readCgroupFile: (file: string) => Promise<string>) => {
    const kernel = await node();
    return measureOutsideQueue({
      policy,
      slice: 'dev-workload.slice',
      cgroupRoot: kernel.cgroupRoot,
      procRoot: kernel.procRoot,
      wait: kernel.window,
      readCgroupFile,
    });
  };
  /* The editor's session scope ends during the walk: cgroupfs answers its files with ENODEV. */
  for (const file of [`${editor}/cgroup.procs`, `${editor}/cpu.stat`]) {
    const found = await measure(failingFor(file, 'ENODEV'));
    expect(found.map((entry) => entry.cgroup)).toEqual([session]);
  }
  /* Control: any other error of a cgroup file is the node's fault and is not passed over. */
  await expect(measure(failingFor(`${editor}/cgroup.procs`, 'EACCES'))).rejects.toThrow(
    'EACCES',
  );
  await expect(measure(failingFor(`${editor}/cpu.stat`, 'EIO'))).rejects.toThrow('EIO');
});
