/*
 * A node runs its PM2 daemon in a unit of its own, apart from the release that maintains it. A
 * daemon started by the first `pm2` call of a native test shares the test's cgroup instead, so
 * every short-lived child of the test (a `pm2` client, a reader of the process table, the
 * release CLI) is a member of the predecessor's scope, and one still alive when maintenance
 * counts the scope is refused as `cgroup-unknown-member` — a refusal that is right on a node and
 * a flake in the test.
 *
 * Run through `nativeScopeCommand`, this file sits in a cgroup of its own and starts the daemon
 * of `PM2_HOME` there (`pm2 ping`), beside the test's cgroup. A nested fixture proves it with
 * `assertPm2DaemonApart` before it maintains anything.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { writePm2SysmonitDisabled } from '../../src/supervisor/pm2-sysmonit.ts';

const cgroupOf = async (pid: number | 'self') =>
  (await readFile(`/proc/${pid}/cgroup`, 'utf8')).trim();

/** Refuses a PM2 daemon of `pm2Home` that lives in the cgroup of this process. */
export async function assertPm2DaemonApart(pm2Home: string): Promise<void> {
  const daemon = Number((await readFile(path.join(pm2Home, 'pm2.pid'), 'utf8')).trim());
  if (!Number.isInteger(daemon) || daemon <= 0)
    throw new Error(`pm2-daemon-unknown: ${pm2Home}/pm2.pid names no process`);
  const [own, daemons] = await Promise.all([cgroupOf('self'), cgroupOf(daemon)]);
  if (own === daemons)
    throw new Error(
      `pm2-daemon-shares-the-test-cgroup: daemon ${daemon} is in ${daemons}; start it with pm2-daemon-in-own-scope.ts`,
    );
}

if (import.meta.main) {
  if (!Bun.env.PM2_HOME) throw new Error('pm2-daemon-in-own-scope requires PM2_HOME');
  /* Disable PM2 7.1+ SysMetrics before daemon boot so 30s df/mount probes never enter the app cgroup. */
  await writePm2SysmonitDisabled(Bun.env.PM2_HOME);
  const started = await runProcess(['pm2', 'ping'], '/', { timeoutMs: 30_000 });
  if (started.exitCode !== 0)
    throw new Error(`pm2 ping failed (${started.exitCode}): ${started.stderr}`);
}
