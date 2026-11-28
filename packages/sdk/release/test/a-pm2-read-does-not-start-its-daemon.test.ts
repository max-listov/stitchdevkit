import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  type CapturedCommand,
  runStageCommand,
  type StageCapture,
} from '../src/engine/command.ts';
import {
  pm2CommandEnvironment,
  pm2DaemonProbe,
  pm2DaemonState,
  readPm2Daemon,
  readPm2HostInventory,
} from '../src/host-apps/pm2/inventory.ts';

/*
 * An observer only reads. `pm2 jlist` against a home with no daemon starts one, so a host
 * whose PM2 was down had one after somebody looked at it. The read asks the daemon's own
 * socket whether it is there first: a home without a daemon answers an empty list, a home that
 * cannot be told from one without a daemon answers unavailable, and neither runs `pm2`.
 */

const tempRoot = temporaryRoots();

const pm2 = Bun.which('pm2');
if (!pm2) throw new Error('pm2 is required by this suite');
const PM2 = pm2;

/** PM2's own daemon in `home`, read the way an observer reads it. */
const daemonIn =
  (home: string) => (options?: { signal?: AbortSignal; timeoutMs?: number }) =>
    readPm2Daemon({
      executable: PM2,
      environment: { PM2_HOME: home },
      ...(options ? { options } : {}),
    });

/*
 * The daemon's socket is PM2's own layout: a program that only answers to the name (a node's own
 * wrapper, a test double) is asked itself, and PM2 itself is read through its daemon.
 */
test('only PM2 itself is read through its daemon', async () => {
  const root = await tempRoot('pm2-double-');
  const double = path.join(root, 'pm2');
  await writeFileExactMode(double, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
  expect(await pm2DaemonProbe(double)()).toEqual({ status: 'not-pm2' });
  expect((await pm2DaemonProbe(PM2)()).status).not.toBe('not-pm2');
});

/** A capture of the real `pm2`, in the given home. */
function inHome(home: string): StageCapture {
  return (command) =>
    runStageCommand({ ...command, env: { ...command.env, PM2_HOME: home } });
}

test('a PM2 home with no daemon is read as empty without starting one', async () => {
  const home = await tempRoot.forSockets('pm2-cold-read-');
  const before = await readdir(home);
  const read = await readPm2HostInventory({
    capture: inHome(home),
    command: 'pm2',
    daemon: daemonIn(home),
  });
  expect(read).toEqual({ status: 'ok', processes: [], rejected: [] });
  /* Nothing was started: PM2 writes its pid file and sockets the moment a daemon runs. */
  expect(await readdir(home)).toEqual(before);
  expect(await pm2DaemonState({ PM2_HOME: home })).toBe('absent');
}, 30_000);

test('a running daemon is read over its socket, never by running pm2, and a pid file that names nothing is no daemon', async () => {
  const home = await tempRoot.forSockets('pm2-warm-read-');
  const environmentWith = { PM2_HOME: home };
  try {
    /* A process in the list is the proof that the daemon was read, not the empty no-daemon answer. */
    const started = await runProcess(
      ['pm2', 'start', '/bin/sleep', '--name', 'warm-read-fixture', '--', '600'],
      process.cwd(),
      { environmentWith },
    );
    expect(started.exitCode).toBe(0);
    expect(await pm2DaemonState({ PM2_HOME: home })).toBe('running');
    const { capture, asked } = forbidden();
    const read = await readPm2HostInventory({
      capture,
      command: 'pm2',
      daemon: daemonIn(home),
    });
    if (read.status !== 'ok') throw new Error(`inventory ${read.status}`);
    expect(read.processes.map((process) => process.name)).toEqual(['warm-read-fixture']);
    /* The list came from the daemon itself: `pm2` was never run to print it. */
    expect(asked).toEqual([]);
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
  /* A pid file is not consulted: one left by a daemon that died names nothing alive. */
  const stale = await tempRoot('pm2-stale-home-');
  /* The pid of a shell that has exited by the time it is read. */
  const gone = await runProcess(['sh', '-c', 'echo $$'], stale);
  await writeFile(path.join(stale, 'pm2.pid'), gone.stdout);
  expect(await pm2DaemonState({ PM2_HOME: stale })).toBe('absent');
  /* A home PM2 derives from HOME, as PM2 itself does. */
  expect(await pm2DaemonState({ HOME: path.join(stale, 'nobody') })).toBe('absent');
}, 60_000);

/*
 * `pm2` runs through `#!/usr/bin/env node`. A declared pm2 beside its own node (a version
 * manager's directory) is found with that node; the bounded path alone does not name it.
 */
test('a declared pm2 runs with the interpreter beside it', async () => {
  const root = await tempRoot('pm2-beside-node-');
  const interpreter = path.join(root, 'pm2-fixture-node');
  await writeFileExactMode(interpreter, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
  const pm2 = path.join(root, 'pm2');
  await writeFileExactMode(pm2, '#!/usr/bin/env pm2-fixture-node\n', { mode: 0o755 });
  expect(pm2CommandEnvironment(pm2).env?.PATH?.split(path.delimiter)[0]).toBe(root);
  expect(pm2CommandEnvironment('pm2')).toEqual({ pathPolicy: 'bounded-system' });
  const read = await readPm2HostInventory({ capture: runStageCommand, command: pm2 });
  expect(read).toEqual({ status: 'ok', processes: [], rejected: [] });
  /* The same script on the bounded path alone does not find its interpreter. */
  const bare = await runStageCommand({
    command: pm2,
    args: ['jlist'],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4096 }, exit: 'judge' },
    timeoutMs: 10_000,
  });
  expect(bare.exitCode).not.toBe(0);
});

/** A capture that fails the test the moment anything asks it to run `pm2`. */
function forbidden() {
  const asked: string[] = [];
  const capture: StageCapture = async (command): Promise<CapturedCommand> => {
    asked.push([command.command, ...command.args].join(' '));
    return { exitCode: 0, stdout: '[]', stderr: '' };
  };
  return { capture, asked };
}

/*
 * The pid file used to decide. One that could not be read, held no pid or named a live process
 * that was not PM2 all read as "running", and `pm2 jlist` then started the daemon the read was
 * meant not to start. None of them is consulted now: with no daemon behind the socket the read
 * is the empty list, and the capture is never asked to run `pm2`.
 */
test('a pid file that is unreadable, garbage or a stranger’s live pid starts nothing', async () => {
  const unreadable = await tempRoot.forSockets('pm2-pid-dir-');
  await mkdir(path.join(unreadable, 'pm2.pid'));
  const garbage = await tempRoot.forSockets('pm2-pid-garbage-');
  await writeFile(path.join(garbage, 'pm2.pid'), 'not a pid\n');
  const stranger = await tempRoot.forSockets('pm2-pid-live-');
  /* This very test process is alive, and it is not PM2. */
  await writeFile(path.join(stranger, 'pm2.pid'), `${process.pid}\n`);
  for (const home of [unreadable, garbage, stranger]) {
    const { capture, asked } = forbidden();
    const read = await readPm2HostInventory({
      capture,
      command: 'pm2',
      daemon: daemonIn(home),
    });
    expect(read).toEqual({ status: 'ok', processes: [], rejected: [] });
    expect(asked).toEqual([]);
  }
});

test('a regular file at the RPC socket is unavailable, and nothing is run', async () => {
  const home = await tempRoot.forSockets('pm2-rpc-file-');
  await writeFile(path.join(home, 'rpc.sock'), 'not a socket');
  const { capture, asked } = forbidden();
  expect(await pm2DaemonState({ PM2_HOME: home })).toBe('unknown');
  expect(
    await readPm2HostInventory({ capture, command: 'pm2', daemon: daemonIn(home) }),
  ).toMatchObject({ status: 'unavailable', reason: 'daemon-unknown' });
  expect(asked).toEqual([]);
});

test('a home whose daemon cannot be told from a dead one is unavailable, and nothing is run', async () => {
  /* A home whose socket path no platform can connect to (longer than `sun_path`): nothing says why. */
  const home = path.join('/tmp', 'pm2-home-'.padEnd(200, 'x'));
  const { capture, asked } = forbidden();
  expect(await pm2DaemonState({ PM2_HOME: home })).toBe('unknown');
  expect(
    await readPm2HostInventory({
      capture,
      command: 'pm2',
      daemon: daemonIn(home),
    }),
  ).toMatchObject({ status: 'unavailable', reason: 'daemon-unknown' });
  expect(asked).toEqual([]);
});

/*
 * A daemon that answered its socket and then could not give its list — it ended in between, or
 * what listens is not PM2 — was the window in which `pm2 jlist` started a new one. The list is
 * now read over that socket alone, so the read is unavailable and nothing is run.
 */
test('a socket that answers but gives no list is unavailable, and pm2 is not run', async () => {
  const home = await tempRoot.forSockets('pm2-socket-mute-');
  const server = createServer((connection) => connection.destroy());
  await new Promise<void>((resolve) =>
    server.listen(path.join(home, 'rpc.sock'), resolve),
  );
  try {
    const { capture, asked } = forbidden();
    const read = await readPm2HostInventory({
      capture,
      command: 'pm2',
      daemon: daemonIn(home),
      options: { timeoutMs: 2_000 },
    });
    expect(read).toMatchObject({ status: 'unavailable', reason: 'rpc-failed' });
    expect(asked).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a socket someone listens on is a daemon, and the one a crash left behind is not', async () => {
  const home = await tempRoot.forSockets('pm2-socket-state-');
  const socket = path.join(home, 'rpc.sock');
  const server = createServer((connection) => connection.end());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    expect(await pm2DaemonState({ PM2_HOME: home })).toBe('running');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  /* A daemon killed without a goodbye leaves its socket file; connecting to it is refused. */
  const crashed = await tempRoot.forSockets('pm2-socket-crashed-');
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(path.join(crashed, 'rpc.sock'))}, () => console.log('listening')); setInterval(() => {}, 1000)`,
    ],
    { stdout: 'pipe' },
  );
  try {
    await child.stdout.getReader().read();
    child.kill('SIGKILL');
    await child.exited;
    expect(await readdir(crashed)).toEqual(['rpc.sock']);
    expect(await pm2DaemonState({ PM2_HOME: crashed })).toBe('absent');
  } finally {
    child.kill('SIGKILL');
  }
});
