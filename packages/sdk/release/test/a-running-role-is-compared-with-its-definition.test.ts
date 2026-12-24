import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { DevStandSystemdUnitSnapshot } from '../src/dev-stand/host-driver.ts';
import { runsEarlierUnitDefinition } from '../src/dev-stand/running-definition.ts';
import {
  forgetPendingLaunchdDefinition,
  recordPendingLaunchdDefinition,
  runsEarlierLaunchdDefinition,
} from '../src/supervisor/launchd-loaded-definition.ts';
import type { LaunchdAgentInspection } from '../src/supervisor/launchd-managed-inspect.ts';
import { renderManagedLaunchdPlist } from '../src/supervisor/launchd-managed-plist.ts';

/*
 * A supervisor runs the definition it read, not the file: a file that says what it should is no proof
 * that the process does. launchd reads a plist only when it loads the job; systemd starts a unit from
 * the file it read last, so there the start and the change are compared.
 */

const tempRoot = temporaryRoots();

test('a loaded launchd job is told from the plist that was rewritten under it', async () => {
  const root = await tempRoot('loaded-definition-');
  const plistPath = path.join(root, 'job.plist');
  const command: [string, ...string[]] = ['/opt/new/launcher', '/opt/bun', 'run', 'api'];
  await writeFile(
    plistPath,
    await renderManagedLaunchdPlist({
      label: 'com.example.job',
      programArguments: command,
      launcher: null,
      workingDirectory: root,
      homeDir: root,
      runAtLoad: true,
      keepAlive: false,
      standardOutPath: path.join(root, 'job.log'),
      standardErrorPath: path.join(root, 'job.log'),
    }),
  );
  const loaded: LaunchdAgentInspection = {
    loaded: true,
    state: 'running',
    jobState: null,
    pid: 10,
    lastExitCode: null,
    lastExitCodeRaw: null,
    plistPath,
    program: command[0],
    arguments: command,
    memoryCurrentBytes: null,
    startedAt: null,
    cpuUsageNSec: null,
  };
  const earlier = (job: LaunchdAgentInspection) =>
    runsEarlierLaunchdDefinition({
      stateRoot: root,
      label: 'com.example.job',
      plistPath,
      loaded: job,
    });
  expect(await earlier(loaded)).toBe(false);
  expect(await earlier({ ...loaded, program: '/opt/old/launcher' })).toBe(true);
  expect(await earlier({ ...loaded, arguments: [...command, '--old'] })).toBe(true);
  /* What launchd does not show proves nothing. */
  expect(await earlier({ ...loaded, program: null, arguments: [] })).toBe(false);

  /* A change the command does not show, such as an environment value, is known by the record. */
  await recordPendingLaunchdDefinition(root, 'com.example.job');
  expect(await earlier(loaded)).toBe(true);
  expect(await earlier({ ...loaded, loaded: false })).toBe(false);
  await forgetPendingLaunchdDefinition(root, 'com.example.job');
  expect(await earlier(loaded)).toBe(false);

  /* A record of an earlier boot is over: launchd loaded every plist as it found it. */
  const records = path.join(root, 'launchd-pending-definitions');
  await mkdir(records, { recursive: true });
  await writeFile(
    path.join(records, 'com.example.job.json'),
    JSON.stringify({
      schema: 'launchd-pending-definition/v1',
      writtenAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  expect(await earlier(loaded)).toBe(false);

  /* The signed launcher was replaced under the job: its file is another one now, at the same path. */
  const launcher = path.join(
    root,
    'StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher',
  );
  await mkdir(path.dirname(launcher), { recursive: true });
  await writeFile(launcher, 'launcher');
  await writeFile(
    plistPath,
    (await readFile(plistPath, 'utf8')).replace(command[0], launcher),
  );
  const { ino } = await stat(launcher);
  const fromFile = (inode: number | null) =>
    runsEarlierLaunchdDefinition({
      stateRoot: root,
      label: 'com.example.job',
      plistPath,
      loaded: {
        ...loaded,
        program: launcher,
        arguments: [launcher, ...command.slice(1)],
      },
      readProgramFiles: async () => (inode === null ? '' : `p10\nftxt\ni${inode}\n`),
    });
  expect([await fromFile(ino), await fromFile(ino + 1), await fromFile(null)]).toEqual([
    false,
    true,
    false,
  ]);
});

test('a systemd unit whose process started before its file changed runs the earlier definition', async () => {
  const root = await tempRoot('unit-definition-');
  const unitPath = path.join(root, 'api.service');
  await writeFile(unitPath, '[Service]\n');
  const changed = new Date('2026-12-24T08:00:10.400Z');
  await utimes(unitPath, changed, changed);
  const live = (startedAt: string): DevStandSystemdUnitSnapshot => ({
    unit: 'api.service',
    loadState: 'loaded',
    activeState: 'active',
    subState: 'running',
    fragmentPath: unitPath,
    mainPid: 10,
    memoryCurrentBytes: null,
    startedAt,
  });
  expect(
    await runsEarlierUnitDefinition(unitPath, live('2026-12-24T08:00:09.000Z')),
  ).toBe(true);
  /* systemd rounds the start down to its second: the same second is not earlier. */
  expect(
    await runsEarlierUnitDefinition(unitPath, live('2026-12-24T08:00:10.000Z')),
  ).toBe(false);
  expect(
    await runsEarlierUnitDefinition(unitPath, {
      ...live('2026-12-24T08:00:09.000Z'),
      mainPid: null,
    }),
  ).toBe(false);
});
