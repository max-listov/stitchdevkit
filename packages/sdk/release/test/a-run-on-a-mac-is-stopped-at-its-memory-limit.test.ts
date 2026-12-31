import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { guardRunMemory, runTreeLimit } from '../src/node/run-memory-guard.ts';
import { runInNodePlace } from '../src/node/run-place-command.ts';
import { decodeFootprint } from '../src/system/darwin-process-rows.ts';
import { parsePsTable } from '../src/system/process-table.ts';

/*
 * One run of broken code took 36 GB of a Mac people were working on. macOS holds one process to a limit and not what it
 * starts, so the tree of the run is weighed. The table comes from `ps` here, which says the same columns on Linux.
 */

const tempRoot = temporaryRoots();
const MIB = 1_024 ** 2;
const GIB = 1_024 ** 3;

const readProcesses = async () =>
  parsePsTable(
    (
      await runProcess(
        ['ps', '-axwwo', 'pid=,ppid=,rss=,time=,etime=,comm='],
        import.meta.dir,
      )
    ).stdout,
  );

/** A shell that starts a program which takes 600 MiB, says its PID and then ends by itself. */
async function runWithin(treeLimitBytes: number) {
  const root = await tempRoot('devkit-memory-limit-');
  const program = path.join(root, 'takes.ts');
  const pidFile = path.join(root, 'pid');
  await Bun.write(
    program,
    `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
const taken: Uint8Array[] = [];
for (let part = 0; part < 12; part += 1) {
  taken.push(new Uint8Array(${50 * MIB}).fill(1));
  await Bun.sleep(20);
}
await Bun.sleep(4_000);
if (taken.length !== 12) process.exit(9);
`,
  );
  const lines: string[] = [];
  const outcome = await runInNodePlace({
    label: 'takes-memory',
    projectId: 'app-alpha',
    kind: 'test',
    /* The program is a grandchild: a limit on the first process alone would not see it. */
    argv: ['sh', '-c', `"${process.execPath}" "${program}"; exit $?`],
    report: (line) => lines.push(line),
    deps: {
      held: () => null,
      disk: null,
      readProcesses,
      take: async () => ({
        status: 'granted',
        held: null,
        wrapper: [],
        memoryMb: null,
        treeLimitBytes,
        release: async () => {},
      }),
    },
  });
  return { outcome, lines, pid: Number(await Bun.file(pidFile).text()) };
}

test('a run whose child holds more than the limit is stopped whole, with the figures', async () => {
  const { outcome, lines, pid } = await runWithin(300 * MIB);
  expect(outcome).toEqual({ status: 'ran', exitCode: 137 });
  const said = lines.filter((line) => line.startsWith('run-memory-exceeded:'));
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(
    /its processes held 0\.\d GiB and may hold 0\.3 GiB \(the setting run-memory-limit, .*; the largest was bun\S*, PID \d+, with 0\.\d GiB$/,
  );
  expect(said[0]).toContain(`PID ${pid},`);
  /* The grandchild itself is gone, and not only the shell the run waited for. */
  await until(
    async () => (await readProcesses()).get(pid)?.name.startsWith('bun') !== true,
    10_000,
  );
});

test('a run below it goes on to its own end', async () => {
  const { outcome, lines } = await runWithin(4 * GIB);
  expect(outcome).toEqual({ status: 'ran', exitCode: 0 });
  expect(lines.filter((line) => line.includes('run-memory-exceeded'))).toEqual([]);
});

test('a limit that cannot be held is said once, and the run is left alone', async () => {
  const lines: string[] = [];
  let reads = 0;
  const guard = guardRunMemory({
    root: process.pid,
    limitBytes: 1,
    report: (line) => lines.push(line),
    readTable: async () => {
      reads += 1;
      throw new Error('process-list-unavailable');
    },
  });
  try {
    await until(() => reads >= 2, 20_000);
  } finally {
    guard.stop();
  }
  expect(lines).toEqual([
    '→ the memory of the run could not be read, so its limit does not hold until it can: process-list-unavailable',
  ]);
});

test('the limit is the setting, or what the run names when that is more, and on a Mac alone', () => {
  const limit = (
    limitGib: number,
    memoryMb?: number,
    platform: NodeJS.Platform = 'darwin',
  ) => runTreeLimit({ limitGib, memoryMb, platform });
  expect(limit(24)).toBe(24 * GIB);
  expect(limit(24, 1_024)).toBe(24 * GIB);
  expect(limit(24, 40_960)).toBe(40 * GIB);
  /* Without the setting nothing is stopped, whatever a run names. */
  expect(limit(0, 1_024)).toBeNull();
  expect(limit(24, undefined, 'linux')).toBeNull();
});

test('the footprint is the eighth number of what macOS says a process used', () => {
  const usage = new Uint8Array(96);
  const view = new DataView(usage.buffer);
  for (let field = 0; field < 10; field += 1)
    view.setBigUint64(16 + field * 8, BigInt(field + 1), true);
  expect(decodeFootprint(usage)).toBe(8);
});
