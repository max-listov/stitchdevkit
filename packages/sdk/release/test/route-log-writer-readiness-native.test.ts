import { expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { DeploymentRouteLogSourceSchema } from '../src/contract/route-logging.ts';
import { createDefaultNginxFragmentDriver } from '../src/node/route/driver.ts';
import {
  inspectRouteLogWriters,
  prepareRouteLogSources,
} from '../src/node/route/route-log-writer.ts';
import { waitForRouteLogWriters } from '../src/node/route/route-log-writer-readiness.ts';
import {
  command,
  nginxFixtureWriterPids,
  selectLoopbackPorts,
} from './fixtures/route-logging-process.ts';

const temp = temporaryRoots();
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test('native: reload signal acknowledgement precedes new writer descriptors, later snapshot verifies', async () => {
  const root = await temp('route-writer-reload-race-');
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const port = await selectLoopbackPorts((reserve) => reserve());
  const config = path.join(root, 'nginx.conf');
  const pidFile = path.join(root, 'nginx.pid');
  const executable = Bun.which('nginx', {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  });
  if (!executable) throw new Error('native nginx is unavailable');
  const wrapper = path.join(root, 'nginx-driver');
  const launcherOutput = path.join(root, 'launcher.stdout');
  const launcherError = path.join(root, 'launcher.stderr');
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec ${quoted(executable)} -p ${quoted(`${root}/`)} -c ${quoted(config)} "$@" < /dev/null > ${quoted(launcherOutput)} 2> ${quoted(launcherError)}\n`,
  );
  await chmod(wrapper, 0o750);
  const oldAccess = path.join(root, 'old-access.log');
  const oldError = path.join(root, 'old-error.log');
  const access = path.join(root, 'new-access.log');
  const error = path.join(root, 'new-error.log');
  const contents = (accessFile: string, errorFile: string) =>
    `pid ${pidFile}; error_log ${errorFile} notice; events { worker_connections 128; } http { access_log ${accessFile} combined; server { listen 127.0.0.1:${port}; server_name example.invalid; return 204; } }\n`;
  await writeFile(config, contents(oldAccess, oldError));
  const driver = createDefaultNginxFragmentDriver(wrapper);
  expect((await driver.test()).ok).toBeTrue();
  let master = 0;
  let paused = false;
  let started = false;
  let resume: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = await command(
      [wrapper],
      'the isolated nginx daemon is stopped by this test finally block',
    );
    expect(start.exitCode).toBe(0);
    started = true;
    await until(
      async () => {
        const published = await readFile(pidFile, 'utf8').catch((cause) => {
          if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
            return '';
          throw cause;
        });
        if (published.trim() === '') return false;
        if (!/^[1-9]\d*$/.test(published.trim()))
          throw new Error('isolated nginx published an invalid process identity');
        master = Number(published.trim());
        return true;
      },
      2000,
      'isolated nginx process identity publication',
    );
    expect(Number.isSafeInteger(master) && master > 0).toBeTrue();
    await until(async () => (await nginxFixtureWriterPids(pidFile)).length >= 2);
    expect((await readFile(`/proc/${master}/cmdline`, 'utf8')).includes(root)).toBeTrue();
    const initially = await command([
      'curl',
      '--fail',
      '--show-error',
      '--silent',
      '--output',
      '/dev/null',
      '--write-out',
      '%{http_code}',
      `http://127.0.0.1:${port}/before-reload`,
    ]);
    expect(initially.exitCode, initially.stderr).toBe(0);
    expect(initially.stdout).toBe('204');
    const sources = [
      DeploymentRouteLogSourceSchema.parse({
        sourceId: 'race-access',
        kind: 'access',
        scope: 'project',
        owner: 'node-owned',
        writerId: 'nginx',
        file: access,
        format: 'combined',
        semanticRevision: 'nginx-route-logs-v1',
        resetCapability: 'preserve-inode',
        retentionSeconds: 3600,
        maxGenerations: 4,
        maxBytes: 1048576,
        mode: 0o640,
        uid,
        gid,
      }),
      DeploymentRouteLogSourceSchema.parse({
        sourceId: 'race-error',
        kind: 'error',
        scope: 'project',
        owner: 'node-owned',
        writerId: 'nginx',
        file: error,
        format: 'nginx-error',
        semanticRevision: 'nginx-route-logs-v1',
        resetCapability: 'preserve-inode',
        retentionSeconds: 3600,
        maxGenerations: 4,
        maxBytes: 1048576,
        mode: 0o640,
        uid,
        gid,
      }),
    ];
    await prepareRouteLogSources(sources, { logRoot: path.dirname(access) });
    process.kill(master, 'SIGSTOP');
    paused = true;
    await until(async () =>
      /\nState:\s+T/.test(await readFile(`/proc/${master}/status`, 'utf8')),
    );
    await writeFile(config, contents(access, error));
    expect((await driver.test()).ok).toBeTrue();
    const input = {
      sources,
      inventorySha256: 'a'.repeat(64),
      capturedAt: new Date().toISOString(),
    };
    // This stable, owned manager opens the new sources while loading the configuration.
    // Forked workers are covered by the native multi-process writer tests separately.
    const snapshot = async () =>
      inspectRouteLogWriters({
        ...input,
        writerPids: [master],
        timeoutMs: 1000,
      });
    const before = await snapshot();
    expect(before.status).toBe('unresolved');
    expect(before.reasons).toEqual([
      'writer-not-open:race-access',
      'writer-not-open:race-error',
    ]);
    await driver.reload();
    const acknowledged = await snapshot();
    expect(acknowledged.status).toBe('unresolved');
    expect(acknowledged.reasons).toEqual(before.reasons);
    expect(
      /\nState:\s+T/.test(await readFile(`/proc/${master}/status`, 'utf8')),
    ).toBeTrue();
    const startedWait = performance.now();
    // sleeps: controlled producer resumes the master; readiness remains false while it is stopped.
    resume = setTimeout(() => {
      process.kill(master, 'SIGCONT');
      paused = false;
    }, 150);
    const inspectWithDriver = (one: typeof input) =>
      waitForRouteLogWriters(one, async (candidate) =>
        inspectRouteLogWriters({
          ...candidate,
          writerPids: [master],
        }),
      );
    const accepted = await inspectWithDriver(input);
    expect(accepted.status).toBe('verified');
    expect(accepted.reasons).toEqual([]);
    expect(accepted.sources.every((one) => one.reopenVerified)).toBeTrue();
    expect(performance.now() - startedWait).toBeGreaterThanOrEqual(100);
    expect((await nginxFixtureWriterPids(pidFile))[0]).toBe(master);
    const response = await command([
      'curl',
      '--fail',
      '--show-error',
      '--silent',
      '--output',
      '/dev/null',
      '--write-out',
      '%{http_code}',
      `http://127.0.0.1:${port}/after-reload`,
    ]);
    expect(response.exitCode, response.stderr).toBe(0);
    expect(response.stdout).toBe('204');
    await until(async () => {
      if ((await readFile(access, 'utf8')).includes('/after-reload')) return true;
      const retry = await command([
        'curl',
        '--fail',
        '--silent',
        '--output',
        '/dev/null',
        `http://127.0.0.1:${port}/after-reload`,
      ]);
      expect(retry.exitCode).toBe(0);
      return false;
    });
    await chmod(access, 0o666);
    const wrongPermissions = await snapshot();
    expect(wrongPermissions.status).toBe('unresolved');
    expect(wrongPermissions.reasons).toContain('writer-permission-mismatch:race-access');
    const permissionStarted = performance.now();
    const driverPermission = await inspectWithDriver(input);
    expect(driverPermission.reasons).toContain('writer-permission-mismatch:race-access');
    expect(performance.now() - permissionStarted).toBeLessThan(1000);
    console.log(
      JSON.stringify({
        signalAcknowledgedBeforeWriters: acknowledged.reasons,
        laterSnapshot: accepted.status,
        permissionNegative: wrongPermissions.reasons,
      }),
    );
  } finally {
    if (resume !== undefined) clearTimeout(resume);
    if (paused && master > 0) {
      if ((await readFile(`/proc/${master}/cmdline`, 'utf8')).includes(root))
        process.kill(master, 'SIGCONT');
    }
    if (started) {
      expect((await command([wrapper, '-s', 'quit'])).exitCode).toBe(0);
      await until(
        async () =>
          readFile(`/proc/${master}/stat`, 'utf8').then(
            () => false,
            (cause) => {
              if (
                cause instanceof Error &&
                'code' in cause &&
                (cause.code === 'ENOENT' || cause.code === 'ESRCH')
              )
                return true;
              throw cause;
            },
          ),
        2000,
        'isolated nginx master exit',
      );
    }
  }
}, 8000);
