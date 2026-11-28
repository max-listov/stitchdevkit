import { expect, test } from 'bun:test';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { Pm2ReadError } from '../src/host-apps/pm2/pm2-rpc-read.ts';
import { readPm2MonitorData } from './fixtures/pm2-monitor-data.ts';
import { nativePm2RpcFixture } from './fixtures/pm2-rpc.ts';

const tempRoot = temporaryRoots();

test('existing native PM2 RPC reads exact scope, while absent/stale/foreign socket never invokes a daemon command', async () => {
  const root = await tempRoot('pm2-read-');
  const managerScope = path.join(root, 'owner');
  const osUid = process.getuid?.() ?? 0;
  const native = await nativePm2RpcFixture({
    managerScope,
    osUid,
    readRows: async () => [
      {
        name: 'worker',
        pid: 123,
        pm_id: 0,
        monit: { cpu: 2, memory: 10 },
        pm2_env: { status: 'online', restart_time: 0, pm_uptime: 1 },
      },
    ],
  });
  try {
    expect(
      (
        await readPm2MonitorData({ managerScope, osUid, executable: native.executable })
      )[0]?.name,
    ).toBe('worker');
    expect(native.calls()).toBe(1);
    await expect(
      readPm2MonitorData({
        managerScope,
        osUid: osUid + 1,
        executable: native.executable,
      }),
    ).rejects.toThrow('scope-owner-mismatch');
    const absent = path.join(root, 'absent');
    await mkdirExactMode(absent, { mode: 0o700, recursive: false });
    await expect(
      readPm2MonitorData({
        managerScope: absent,
        osUid,
        executable: native.executable,
        timeoutMs: 100,
      }),
    ).rejects.toThrow();
    const stale = path.join(root, 'stale');
    await mkdirExactMode(stale, { mode: 0o700, recursive: false });
    const file = path.join(stale, 'rpc.sock');
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(file, resolve));
    // Keep the socket inode but remove its listening endpoint.
    await rename(file, `${file}.retained`);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rename(`${file}.retained`, file);
    await chmod(file, 0o600);
    await expect(
      readPm2MonitorData({
        managerScope: stale,
        osUid,
        executable: native.executable,
        timeoutMs: 100,
      }),
    ).rejects.toThrow('existing-daemon-unavailable');
    expect(native.calls()).toBe(1);
    expect(await Bun.file(path.join(absent, 'pm2.pid')).exists()).toBe(false);
    expect(await Bun.file(path.join(absent, 'logs')).exists()).toBe(false);
  } finally {
    native.close();
  }
});

test('standalone RPC bundles its transport without loading code from the PM2 installation', async () => {
  const root = await tempRoot('pm2-compiled-read-');
  const managerScope = path.join(root, 'owner');
  const osUid = process.getuid?.() ?? 0;
  const native = await nativePm2RpcFixture({
    managerScope,
    osUid,
    readRows: async () => [
      {
        name: 'worker',
        pid: 123,
        pm_id: 0,
        monit: { cpu: 0, memory: 10 },
        pm2_env: { status: 'online', restart_time: 0, pm_uptime: 1 },
      },
    ],
  });
  try {
    const executable = path.join(root, 'pm2-package/bin/pm2');
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFileExactMode(executable, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const entry = path.join(root, 'read.ts');
    const output = path.join(root, 'read');
    await writeFile(
      entry,
      [
        `import {readPm2MonitorData} from ${JSON.stringify(path.resolve(import.meta.dir, './fixtures/pm2-monitor-data.ts'))};`,
        `import axon from ${JSON.stringify(Bun.resolveSync('pm2-axon', path.resolve(import.meta.dir, '../..')))};`,
        `if (process.argv.includes('--legacy-string-control')) {`,
        `  const socket = axon.socket('req'); socket.set('retry timeout', 0);`,
        `  socket.connect(${JSON.stringify(path.join(managerScope, 'rpc.sock'))});`,
        '  await Bun.sleep(30); socket.close();',
        `} else console.log(JSON.stringify(await readPm2MonitorData(${JSON.stringify({ managerScope, osUid, executable })})));`,
      ].join('\n'),
    );
    const { exitCode: buildCode, stderr: buildError } = await runProcess(
      [process.execPath, 'build', entry, '--compile', `--outfile=${output}`],
      process.cwd(),
      { timeoutMs: 10_000 },
    );
    expect(buildError).not.toContain('error:');
    expect(buildCode).toBe(0);
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess([output], root, {
      environment: { PATH: '/usr/bin:/bin' },
      timeoutMs: 5_000,
    });
    expect(stderr).not.toContain('Cannot find module');
    expect(stderr).not.toContain('DEP0169');
    expect(stderr).not.toContain('url.parse');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({
      name: 'worker',
      monit: { cpu: 0, memory: 10 },
      pm2_env: { restart_time: 0 },
    });
    expect(native.calls()).toBe(1);
    const control = await runProcess([output, '--legacy-string-control'], root, {
      environment: { PATH: '/usr/bin:/bin' },
      timeoutMs: 5_000,
    });
    expect(control.exitCode).toBe(0);
    expect(control.stderr).toContain('DEP0169');
    expect(await Bun.file(path.join(managerScope, 'pm2.pid')).exists()).toBe(false);
  } finally {
    native.close();
  }
}, 15000);

const WORKER_ROW = {
  name: 'worker',
  pid: 123,
  pm_id: 0,
  monit: { cpu: 2, memory: 10 },
  pm2_env: { status: 'online', restart_time: 0, pm_uptime: 1 },
};

async function failureOf(read: Promise<unknown>): Promise<Pm2ReadError> {
  const outcome = await read.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(outcome instanceof Pm2ReadError))
    throw new Error('expected the read to fail with Pm2ReadError');
  return outcome;
}

test('a failed PM2 read names its real cause: timeout, abort, daemon error and output budget are distinct', async () => {
  const root = await tempRoot('pm2-read-causes-');
  const osUid = process.getuid?.() ?? 0;
  const scope = (name: string) => path.join(root, name);
  const fixtures: Awaited<ReturnType<typeof nativePm2RpcFixture>>[] = [];
  const start = async (name: string, readRows: () => Promise<unknown>) => {
    const native = await nativePm2RpcFixture({
      managerScope: scope(name),
      osUid,
      readRows,
    });
    fixtures.push(native);
    return native;
  };
  try {
    const silent = await start('silent', () => new Promise(() => {}));
    const timeout = await failureOf(
      readPm2MonitorData({
        managerScope: scope('silent'),
        osUid,
        executable: silent.executable,
        timeoutMs: 150,
      }),
    );
    expect(timeout.code).toBe('pm2-read-timeout');

    const abort = new AbortController();
    const cancelled = failureOf(
      readPm2MonitorData({
        managerScope: scope('silent'),
        osUid,
        executable: silent.executable,
        timeoutMs: 5000,
        signal: abort.signal,
      }),
    );
    // sleeps: lets the read start before it is cancelled.
    await Bun.sleep(50);
    abort.abort();
    expect((await cancelled).code).toBe('pm2-read-cancelled');

    const refusing = await start('refusing', async () => {
      throw new Error('daemon refused getMonitorData');
    });
    const refused = await failureOf(
      readPm2MonitorData({
        managerScope: scope('refusing'),
        osUid,
        executable: refusing.executable,
      }),
    );
    expect(refused.code).toBe('pm2-read-existing-daemon-unavailable');
    expect(refused.cause).toBeDefined();

    const large = await start('large', async () => [WORKER_ROW]);
    const overBudget = await failureOf(
      readPm2MonitorData({
        managerScope: scope('large'),
        osUid,
        executable: large.executable,
        maxBytes: 16,
      }),
    );
    expect(overBudget.code).toBe('pm2-read-output-budget');

    const ok = await readPm2MonitorData({
      managerScope: scope('large'),
      osUid,
      executable: large.executable,
    });
    expect(ok[0]?.name).toBe('worker');
  } finally {
    for (const native of fixtures) native.close();
  }
});

test('a dead socket reports the transport error as the cause', async () => {
  const root = await tempRoot('pm2-read-dead-');
  const osUid = process.getuid?.() ?? 0;
  const native = await nativePm2RpcFixture({
    managerScope: path.join(root, 'live'),
    osUid,
    readRows: async () => [WORKER_ROW],
  });
  try {
    const dead = path.join(root, 'dead');
    await mkdirExactMode(dead, { mode: 0o700, recursive: false });
    const file = path.join(dead, 'rpc.sock');
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(file, resolve));
    await rename(file, `${file}.retained`);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rename(`${file}.retained`, file);
    await chmod(file, 0o600);
    const failure = await failureOf(
      readPm2MonitorData({
        managerScope: dead,
        osUid,
        executable: native.executable,
        timeoutMs: 500,
      }),
    );
    expect(failure.code).toBe('pm2-read-existing-daemon-unavailable');
    expect(failure.cause).toBeInstanceOf(Error);
  } finally {
    native.close();
  }
});
