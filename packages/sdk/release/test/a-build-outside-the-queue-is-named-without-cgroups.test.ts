import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { runNodeSettingsCli } from '../src/node/settings/cli.ts';
import type { OutsideQueuePolicy } from '../src/node/settings/contract.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import type { OutsideQueueEntry } from '../src/run/outside-queue.ts';
import {
  isBuildCommand,
  measureBuildsOutsideQueue,
} from '../src/run/outside-queue-builds.ts';
import { resolveNodeOutsideQueue } from '../src/run/outside-queue-node.ts';
import { watchOutsideQueue } from '../src/run/outside-queue-watch.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const policy: OutsideQueuePolicy = {
  cpuPercent: 150,
  windowSeconds: 2,
};

/** `pid ppid pgid rss time args`, as `ps` on macOS prints it. */
type Row = [
  pid: number,
  parent: number,
  group: number,
  rssKb: number,
  time: string,
  command: string,
];
const table = (rows: readonly Row[]) =>
  rows.map((row) => `${row.slice(0, 5).join('  ')} ${row[5]}`).join('\n');

/** Measures over a script of process tables, one a second, on a clock the script moves. */
function measure(tables: readonly Row[][], holders: number[], loadPerCpu = 0.5) {
  let read = 0;
  let now = 0;
  return measureBuildsOutsideQueue({
    policy,
    holders: async () => holders,
    list: async () => table(tables[read++] ?? []),
    wait: async (milliseconds) => {
      now += milliseconds;
    },
    clock: () => now,
    loadPerCpu: () => loadPerCpu,
  });
}

/* A session that builds an app beside the queue, a run that builds inside it, and a browser. */
const machine = (seconds: number): Row[] => [
  [1, 0, 1, 1000, '9:00.00', '/sbin/launchd'],
  [50, 1, 50, 1000, `0:${String(10 + 5 * seconds).padStart(2, '0')}.00`, '/opt/Browser'],
  [100, 1, 100, 1000, '1:00.00', 'agent --resume'],
  [110, 100, 110, 1000, '0:00.00', "/bin/zsh -c eval 'bun run app:build'"],
  [111, 110, 110, 2048, '0:00.10', 'bun run app:build'],
  [112, 111, 112, 1000, '0:00.00', '/usr/bin/xcrun swiftc -O main.swift'],
  [200, 1, 200, 1000, '0:00.00', 'devkit run --kind build -- bun run app:build'],
  [201, 200, 200, 1000, '0:00.00', 'bun run app:build'],
  [202, 201, 202, 1000, `0:0${3 * seconds}.00`, 'swift-frontend -c Queued.swift'],
];

test('a build outside the queue is named by the command that started it, with what it started', async () => {
  const found = await measure(
    [
      machine(0),
      /* A compiler that starts and ends inside the window is in the account. */
      [...machine(1), [113, 112, 112, 1024, '0:02.00', 'swift-frontend -c A.swift']],
      [...machine(2), [114, 112, 112, 3072, '0:03.00', 'swift-frontend -c B.swift']],
    ],
    [200],
  );
  expect(found).toEqual([
    {
      cgroup: null,
      build: { pid: 111, command: 'bun run app:build' },
      cpuPercent: 250,
      memoryBytes: (2048 + 1000 + 3072) * 1024,
      processes: [
        { pid: 114, cpuPercent: 150, command: 'swift-frontend -c B.swift' },
        { pid: 113, cpuPercent: 100, command: 'swift-frontend -c A.swift' },
        { pid: 111, cpuPercent: 0, command: 'bun run app:build' },
      ],
    },
  ]);
});

test('the same build is not named when a run place holds it, even after its parent is gone', async () => {
  const orphan = (time: string): Row => [
    203,
    1,
    202,
    1000,
    time,
    'swift-frontend -c Orphan.swift',
  ];
  const tables = [0, 1, 2].map((second) => [
    ...machine(second).filter(([pid]) => pid < 110 || pid >= 200),
    orphan(`0:0${3 * second}.00`),
  ]);
  expect(await measure(tables, [200])).toEqual([]);
  /* Control: without the holder both the run and the process that left its tree are outside. */
  const found = await measure(tables, []);
  expect(found.map((entry) => entry.build?.pid).sort()).toEqual([201, 203]);
});

test('a build on an overloaded machine is judged by what it asked for, not by the share it got', async () => {
  const compiler = (time: string): Row => [
    500,
    1,
    500,
    1000,
    time,
    'swiftc -w -O main.swift',
  ];
  const tables = [[compiler('0:01.00')], [compiler('0:01.40')], [compiler('0:01.80')]];
  /* 40% of a core while five threads wait for each: two cores' worth of work. */
  expect((await measure(tables, [], 5)).map((entry) => entry.cpuPercent)).toEqual([40]);
  /* Control: the same 40% on a machine with cores to spare is a light build. */
  expect(await measure(tables, [])).toEqual([]);
});

test('a build daemon works for the queue while the build that asks it holds a place', async () => {
  const daemon = (seconds: number): Row => [
    300,
    1,
    300,
    1000,
    `0:${String(10 + 4 * seconds).padStart(2, '0')}.00`,
    '/opt/jdk/bin/java --add-opens=java.base/java.util=ALL-UNNAMED -cp /g/gradle-daemon-main-9.0.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.0',
  ];
  const client = (pid: number, parent: number): Row => [
    pid,
    parent,
    pid,
    1000,
    '0:00.20',
    'java -Xmx64m -classpath /srv/app/gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain assemble',
  ];
  const holder: Row = [
    200,
    1,
    200,
    1000,
    '0:00.00',
    'devkit run --kind build -- ./gradlew',
  ];
  const tables = (...others: Row[]) =>
    [0, 1, 2].map((second) => [holder, daemon(second), ...others]);
  expect(await measure(tables(client(210, 200)), [200])).toEqual([]);
  /* Controls: a client outside, and a daemon nobody in the queue asks. */
  for (const others of [[client(210, 200), client(400, 1)], []]) {
    const [found] = await measure(tables(...others), [200]);
    expect(found?.build).toEqual({
      pid: 300,
      command: 'java org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.0',
    });
    expect(found?.cpuPercent).toBe(400);
  }
});

test('a build is told from what only looks like one', () => {
  for (const command of [
    '/Applications/Xcode.app/Contents/Developer/usr/bin/swift-frontend -frontend -c a.swift',
    'swift build -c release',
    '/Users/example-user/.cargo/bin/cargo build --release',
    '/usr/bin/java -Xmx2g org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.0',
    'node /srv/example/node_modules/.bin/next build',
    'next-build (v16)',
    'bun test',
    'bun --bun x tsc -p tsconfig.json',
    'go test ./...',
  ])
    expect([command, isBuildCommand(command)]).toEqual([command, true]);
  for (const command of [
    'agent -p run next build and cargo build',
    'swift-format lint a.swift',
    'node /srv/example/node_modules/.bin/next dev',
    'node_modules/.bin/tsgo --lsp --stdio',
    'node node_modules/.bin/tsc --watch',
    'node_modules/.bin/tsgo -w',
    'bun run dev',
    'go run .',
  ])
    expect([command, isBuildCommand(command)]).toEqual([command, false]);
});

test('a queue without cgroups measures the live process table and names the project', async () => {
  const root = await tempRoot('outside-queue-builds-');
  const profileFile = path.join(root, 'profile.json');
  await writeNodeSettings(root, { places: 1, 'queue-folder': root });
  /* Control: a queue whose node says nothing about the work outside it measures nothing. */
  expect(await resolveNodeOutsideQueue(profileFile)).toEqual({
    status: 'not-declared',
    missing: 'outside-queue',
  });
  await writeNodeSettings(root, {
    'outside-queue': { ...policy, cpuPercent: 20, windowSeconds: 1 },
  });
  const project = path.join(root, 'project');
  await mkdir(project);
  await writeFile(
    path.join(project, '.passport.json'),
    JSON.stringify({
      identity: { repositoryId: 'example/outside', project: 'outside-example' },
    }),
  );
  await writeFile(path.join(project, 'cargo.ts'), 'for (;;) Math.random();\n');
  /* The shell ends at once, so the build is nobody's child: under this test it would be the test's. */
  const shell = await runProcess(
    ['/bin/sh', '-c', '"$0" cargo.ts build >/dev/null 2>&1 & echo $!', process.execPath],
    project,
    { leaves: 'the build this test measures and stops itself' },
  );
  const pid = Number(shell.stdout);
  try {
    const node = await resolveNodeOutsideQueue(profileFile);
    if (node.status !== 'declared') throw new Error(node.status);
    /* One window that names it is the proof: on a loaded machine the next may give it no CPU at all. */
    let mine: OutsideQueueEntry | undefined;
    await until(async () => {
      mine = (await node.measure()).find((entry) =>
        entry.processes.some((one) => one.pid === pid),
      );
      return mine !== undefined;
    });
    expect(mine).toMatchObject({
      cgroup: null,
      build: { pid },
      project: 'outside-example',
    });
  } finally {
    process.kill(pid, 'SIGKILL');
  }
});

test('a window nobody could read does not fail the run it watches, and says why', async () => {
  const watch = await watchOutsideQueue({
    environment: {},
    resolve: async () => ({
      status: 'declared',
      policy,
      measure: async () => {
        throw new Error('ps did not answer');
      },
    }),
  });
  if (!watch) throw new Error('nothing is watched');
  expect(await watch.stop()).toEqual({ found: [], unmeasured: 'ps did not answer' });
});

test('the machine is read in one window of six, and the busiest of them is kept', async () => {
  const rests: number[] = [];
  const loads = [160, 900, 200];
  const third = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const watch = await watchOutsideQueue({
    environment: {},
    resolve: async () => ({
      status: 'declared',
      policy,
      measure: async () => [
        {
          cgroup: null,
          build: { pid: 7, command: 'swift build' },
          cpuPercent: loads[rests.length] ?? 0,
          memoryBytes: 0,
          processes: [],
          project: null,
          directory: null,
        },
      ],
    }),
    rest: async (milliseconds) => {
      rests.push(milliseconds);
      if (rests.length < loads.length) return;
      third.resolve();
      await ended.promise;
    },
  });
  if (!watch) throw new Error('nothing is watched');
  await third.promise;
  const stopped = watch.stop();
  ended.resolve();
  expect((await stopped).found.map(({ cpuPercent }) => cpuPercent)).toEqual([900]);
  expect(rests).toEqual([10_000, 10_000, 10_000]);
});

test('devkit settings writes what the measurement reads, and a refused value leaves the one before', async () => {
  const targetRoot = await tempRoot('outside-queue-settings-');
  await stageRunQueue(targetRoot, 2);
  const run = async (...args: string[]) => {
    const said: string[] = [];
    const exitCode = await runNodeSettingsCli({
      args,
      targetRoot,
      stdout: (text) => said.push(text),
      stderr: (text) => said.push(text),
    });
    return { exitCode, text: said.join('') };
  };
  const { profileFile } = hostAppsPlatformPaths({ targetRoot });
  const held = () =>
    readNodeSettings(path.dirname(profileFile), (settings) => settings['outside-queue']);
  const value = (document: object) => [
    'outside-queue',
    '--value',
    JSON.stringify(document),
  ];
  expect((await run(...value(policy), '--why', 'the test')).exitCode).toBe(0);
  expect(held()).toEqual(policy);
  expect(await resolveNodeOutsideQueue(profileFile)).toMatchObject({
    status: 'declared',
    policy,
  });
  expect((await run('outside-queue')).text).toContain(JSON.stringify(policy));
  const refused = await run(
    ...value({ ...policy, windowSeconds: 0 }),
    '--why',
    'the test',
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.text).toContain('windowSeconds');
  expect(held()).toEqual(policy);
});
