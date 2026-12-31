import { expect, test } from 'bun:test';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { mayBuild, measureBuildsOutsideQueue } from '../src/run/outside-queue-builds.ts';
import { commandRowsReader, nativeCommandRows } from '../src/run/outside-queue-rows.ts';
import {
  decodeProcessCommand,
  loadDarwinProcessCommand,
} from '../src/system/darwin-process-commands.ts';
import {
  type DarwinProcessRow,
  decodeShortInfo,
} from '../src/system/darwin-process-rows.ts';

/*
 * Every active run of a Mac started `ps` once a second while it looked for builds outside the queue. The answer
 * of `KERN_PROCARGS2` below is written word by word as the kernel lays it out.
 */

const answer = (count: number, text: string): Uint8Array => {
  const words = new TextEncoder().encode(text);
  const bytes = new Uint8Array(4 + words.length);
  new DataView(bytes.buffer).setInt32(0, count, true);
  bytes.set(words, 4);
  return bytes;
};

const row = (pid: number, more: Partial<DarwinProcessRow> = {}): DarwinProcessRow => ({
  pid,
  parent: 1,
  group: pid,
  isEnded: false,
  memoryBytes: 10,
  cpuMs: 1_500,
  runsMs: 9_000,
  name: 'bun',
  ...more,
});
/** What macOS says of a process of another account. */
const FOREIGN = { memoryBytes: null, cpuMs: null, runsMs: null };

test('a command line is its arguments, without the path before them and the environment after', () => {
  const read = (count: number, text: string) => decodeProcessCommand(answer(count, text));
  expect(read(3, '/opt/bin/bun\0\0\0\0bun\0run\0app:build\0SECRET=1\0')).toBe(
    'bun run app:build',
  );
  expect(read(2, '/bin/sh\0sh\0\0PATH=/bin\0')).toBe('sh');
  expect(read(2, '/bin/sh\0sh\0-c')).toBe('sh -c');
  expect([read(0, '/bin/sh\0'), read(1, '/bin/sh'), read(1, '/bin/sh\0\0')]).toEqual([
    null,
    null,
    null,
  ]);
  expect(decodeProcessCommand(new Uint8Array(4))).toBeNull();
});

test('a process is told by its arguments, and by its name where they are not to be had', () => {
  const rows = nativeCommandRows(
    [
      row(10),
      row(11, { name: 'swiftc' }),
      row(12, { ...FOREIGN, name: 'mds_stores' }),
      row(13, { ...FOREIGN, name: 'node', isEnded: true }),
    ],
    (pid) => (pid === 10 ? 'bun run app:build' : null),
    mayBuild,
  );
  expect([...(rows?.values() ?? [])]).toEqual([
    {
      ...{ pid: 10, parent: 1, group: 10 },
      ...{ memoryBytes: 10, cpuSeconds: 1.5, command: 'bun run app:build' },
    },
    {
      ...{ pid: 11, parent: 1, group: 11 },
      ...{ memoryBytes: 10, cpuSeconds: 1.5, command: 'swiftc' },
    },
    {
      ...{ pid: 12, parent: 1, group: 12 },
      ...{ memoryBytes: 0, cpuSeconds: 0, command: 'mds_stores' },
    },
  ]);
});

test.each(['node', 'java', 'swift', 'cargo', 'swift-frontend', 'xcodebuild'])(
  '%s of another account may be a build, and only ps can tell',
  (name) => {
    expect(
      nativeCommandRows([row(10), row(11, { ...FOREIGN, name })], () => 'bun', mayBuild),
    ).toBeNull();
  },
);

test('an ended process of another account is known by its state', () => {
  const short = new Uint8Array(64);
  const view = new DataView(short.buffer);
  view.setUint32(0, 200, true);
  view.setUint32(12, 5, true);
  expect(decodeShortInfo(short)).toMatchObject({ pid: 200, isEnded: true });
});

test('every process of this machine is read with its command line, by whichever way it has', async () => {
  const read = await commandRowsReader({ mayBuild });
  const own = (await read()).get(process.pid);
  expect(own).toMatchObject({ pid: process.pid, parent: process.ppid });
  expect(own?.command).toContain('bun');
  expect(own?.memoryBytes ?? 0).toBeGreaterThan(5 * 1_048_576);
});

testRequiring(process.platform === 'darwin' ? null : 'a macOS host')(
  'this Mac shows the command line of a build and what it takes, as ps does',
  async () => {
    const commandOf = await loadDarwinProcessCommand();
    /* A shell that keeps one processor busy under the name of a build tool. */
    const child = spawnUnderTest(
      ['/bin/bash', '-c', 'exec -a cargo /bin/bash -c "while :; do :; done" build'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    try {
      await until(() => commandOf?.(child.pid)?.startsWith('cargo ') === true);
      const { stdout } = await runProcess(
        ['ps', '-ww', '-o', 'args=', '-p', `${child.pid}`],
        '/',
      );
      expect(commandOf?.(child.pid)).toBe(stdout.trim());
      expect(commandOf?.(1)).toBeNull();
      const found = await measureBuildsOutsideQueue({
        policy: { cpuPercent: 10, windowSeconds: 1 },
        holders: async () => [],
        loadPerCpu: () => 1,
      });
      expect(found.map(({ build }) => build?.pid)).toContain(child.pid);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
    }
  },
);
