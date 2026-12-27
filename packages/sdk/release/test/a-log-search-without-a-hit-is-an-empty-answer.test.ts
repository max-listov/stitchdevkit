import { describe, expect, test } from 'bun:test';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { logsDevStand } from '../src/dev-stand/observe.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { isJournalctlNoMatchExit } from '../src/foreign-text/journalctl.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { createDefaultTargetJournalQuery } from '../src/node/logs/target-log-journal.ts';

const CURSOR = '-- cursor: s=1;i=2\n';
const DENIED = 'No journal files were opened due to insufficient permissions.\n';

/** `journalctl` that ends with 1 and prints this. */
const answering =
  (stdout: string, stderr: string): StageCapture =>
  async () => ({ exitCode: 1, stdout, stderr });

const devLogs = (stdout: string, stderr: string, match?: string) =>
  logsDevStand({
    declaration: defineDevStand({
      id: 'demo',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'test' },
        },
      ],
    }),
    driver: createDefaultDevStandHostDriver({
      platform: 'linux',
      runJournalctlCapture: async () => ({
        exitCode: 1,
        signal: null,
        descendantsStopped: false,
        stdout: new TextEncoder().encode(stdout),
        stderr: new TextEncoder().encode(stderr),
      }),
    }),
    json: true,
    ...(match === undefined ? {} : { match }),
  });

const hostLogs = (stdout: string, stderr: string, match?: string) =>
  createDefaultHostAppsDriver({ capture: answering(stdout, stderr) }).journal(
    'demo-api-dev.service',
    5,
    undefined,
    undefined,
    match === undefined ? {} : { match },
  );

const targetLogs = (stdout: string, stderr: string, match?: string) =>
  createDefaultTargetJournalQuery(answering(stdout, stderr))({
    unit: 'demo-api-dev.service',
    namespace: null,
    reverse: false,
    lines: 5,
    ...(match === undefined ? {} : { match }),
  });

describe('a search of a journal that ends with 1', () => {
  test('and prints no reason found nothing', async () => {
    expect(await devLogs('', '', 'absent')).toMatchObject({ lines: [], entries: [] });
    expect(await hostLogs(CURSOR, '', 'absent')).toEqual({
      status: 'ok',
      lines: [],
      entries: [],
      cursor: 's=1;i=2',
    });
    expect(await targetLogs('', '', 'absent')).toEqual({ status: 'ok', entries: [] });
  });

  test('and names a reason failed with it', async () => {
    await expect(devLogs('', DENIED, 'absent')).rejects.toThrow(
      'insufficient permissions',
    );
    expect(await hostLogs('', DENIED, 'absent')).toEqual({ status: 'unavailable' });
    await expect(targetLogs('', DENIED, 'absent')).rejects.toThrow(
      'insufficient permissions',
    );
  });

  test('is a failure without a reason when nothing was searched for', async () => {
    await expect(devLogs('', '')).rejects.toThrow('dev-stand-command-failed');
    expect(await hostLogs('', '')).toEqual({ status: 'unavailable' });
    await expect(targetLogs('', '')).rejects.toThrow('exit code 1');
  });
});

test('another exit code, a signal and an entry beside it are not an empty search', () => {
  const quiet = { stdout: '', stderr: '' };
  expect(isJournalctlNoMatchExit({ exitCode: 1, ...quiet })).toBe(true);
  expect(isJournalctlNoMatchExit({ exitCode: 2, ...quiet })).toBe(false);
  expect(isJournalctlNoMatchExit({ exitCode: null, ...quiet })).toBe(false);
  expect(
    isJournalctlNoMatchExit({ exitCode: 1, stdout: '{"MESSAGE":"a"}\n', stderr: '' }),
  ).toBe(false);
});
