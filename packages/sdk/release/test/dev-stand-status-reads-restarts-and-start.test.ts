import { expect, test } from 'bun:test';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';

/*
 * What `devkit dev status` reads of a role from systemd: its restarts and when its running process
 * started. systemd keeps `ExecMainStartTimestamp` after the process is gone, so a stopped role
 * must not read as started at its last run. The answer is asked for in UTC, which systemd 249
 * understands and which parses the same in any zone the node runs in.
 */
test('a unit snapshot carries NRestarts and the start of its running process, and no start without one', async () => {
  const asked: string[][] = [];
  const answer = [
    'Id=api.service',
    'LoadState=loaded',
    'ActiveState=active',
    'SubState=running',
    'FragmentPath=/etc/systemd/system/api.service',
    'MainPID=4242',
    'MemoryCurrent=1048576',
    'NRestarts=2',
    'ExecMainStartTimestamp=Fri 2026-12-11 22:28:23 UTC',
    '',
    'Id=web.service',
    'LoadState=loaded',
    'ActiveState=inactive',
    'SubState=dead',
    'FragmentPath=/etc/systemd/system/web.service',
    'MainPID=0',
    'MemoryCurrent=[not set]',
    'NRestarts=3',
    'ExecMainStartTimestamp=Fri 2026-12-11 20:00:00 UTC',
    '',
  ].join('\n');
  const driver = createDefaultDevStandHostDriver({
    platform: 'linux',
    runSystemctl: async (args) => {
      asked.push([...args]);
      return {
        argv: ['systemctl', ...args],
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdout: new TextEncoder().encode(answer),
        stderr: new Uint8Array(),
        stdoutTruncated: false,
        stderrTruncated: false,
        descendantsStopped: false,
      };
    },
  });
  const snapshots = await driver.showUnits(['api.service', 'web.service']);
  expect(asked[0]).toContain('--timestamp=utc');
  expect(snapshots.get('api.service')).toMatchObject({
    mainPid: 4242,
    restarts: 2,
    startedAt: '2026-12-11T22:28:23.000Z',
  });
  const stopped = snapshots.get('web.service');
  expect(stopped).toMatchObject({ mainPid: null, restarts: 3 });
  expect(stopped?.startedAt).toBeUndefined();
});
