import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { DevStandRunnerRefusal } from '../src/dev-stand/contract.ts';
import type { DevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { devStandLaunchdLogPath } from '../src/dev-stand/launchd-plan.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { withSystemdDevStandsObservation } from '../src/host-apps/dev-stand-observation.ts';
import { withLaunchdDevStandsObservation } from '../src/host-apps/launchd-dev-stand-observation.ts';
import {
  extractLogLineTimestamp,
  filterLogEntries,
  formatJournalctlSinceUtc,
  isValidLogSinceQuery,
  parseJournalJsonOutput,
  parseLogSinceInstant,
} from '../src/host-apps/log-query.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { renderQuickRunUnit } from '../src/quick-run/render.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  createProjectWithPassport,
  renderOwnedUnit,
} from './fixtures/host-apps-dev-stands-world.ts';

const tempRoot = temporaryRoots();
const encoder = new TextEncoder();

function cmdOutcome(exitCode: number | null, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
  };
}

function journalJsonLine(input: {
  tsMs: number;
  message: string | number[] | null;
  cursor: string;
}): string {
  return JSON.stringify({
    __REALTIME_TIMESTAMP: String(BigInt(input.tsMs) * 1_000n),
    __CURSOR: input.cursor,
    MESSAGE: input.message,
  });
}

async function writeLaunchdDevStandFixture(input: {
  agentsDir: string;
  standId: string;
  role: string;
  unit: string;
  projectRoot: string;
  logPath: string;
}): Promise<{ label: string; plistPath: string }> {
  const label = devStandLaunchdLabel(input.unit);
  const plistPath = path.join(input.agentsDir, devStandLaunchdPlistFilename(input.unit));
  const xml = await renderManagedLaunchdPlist({
    launcher: null,
    label,
    programArguments: ['/usr/local/bin/bun', 'run', input.role],
    workingDirectory: input.projectRoot,
    homeDir: '/Users/example-user',
    runAtLoad: true,
    keepAlive: true,
    standardOutPath: input.logPath,
    standardErrorPath: input.logPath,
  });
  const stamped = stampManagedLaunchdPlist(xml, 'dev-stand', {
    id: input.standId,
    role: input.role,
    root: input.projectRoot,
    unit: input.unit,
    kind: 'service',
    logPath: input.logPath,
  });
  await writeFile(plistPath, stamped.contents, 'utf8');
  return { label, plistPath };
}

async function writeLaunchdQuickRunFixture(input: {
  agentsDir: string;
  name: string;
  cwd: string;
  logPath: string;
}): Promise<{ label: string; plistPath: string }> {
  const label = quickRunLaunchdLabel(input.name);
  const plistPath = path.join(input.agentsDir, quickRunLaunchdPlistFilename(input.name));
  const xml = await renderManagedLaunchdPlist({
    launcher: null,
    label,
    programArguments: ['/usr/local/bin/bun', 'run', 'serve'],
    workingDirectory: input.cwd,
    homeDir: '/Users/example-user',
    runAtLoad: true,
    keepAlive: true,
    standardOutPath: input.logPath,
    standardErrorPath: input.logPath,
  });
  const stamped = stampManagedLaunchdPlist(xml, 'quick-run', {
    name: input.name,
    cwd: input.cwd,
    executable: '/usr/local/bin/bun',
    args: ['run', 'serve'],
    env: {},
    envFile: null,
    port: null,
    memoryMb: 512,
    cpuPercent: 100,
    restart: 'on-failure',
    logPath: input.logPath,
  });
  await writeFile(plistPath, stamped.contents, 'utf8');
  return { label, plistPath };
}

describe('host-apps log query primitives', () => {
  test('parses strict ISO-8601 instants and compact durations and rejects malformed inputs', () => {
    const now = new Date('2026-12-11T12:00:00.000Z');
    expect(parseLogSinceInstant('2026-12-11T11:45:00Z', now)?.toISOString()).toBe(
      '2026-12-11T11:45:00.000Z',
    );
    expect(parseLogSinceInstant('2026-12-11T15:30:00+04:00', now)?.toISOString()).toBe(
      '2026-12-11T11:30:00.000Z',
    );
    expect(parseLogSinceInstant('15m', now)?.toISOString()).toBe(
      '2026-12-11T11:45:00.000Z',
    );
    expect(parseLogSinceInstant('1h30m', now)?.toISOString()).toBe(
      '2026-12-11T10:30:00.000Z',
    );
    expect(parseLogSinceInstant('500ms', now)?.toISOString()).toBe(
      '2026-12-11T11:59:59.500Z',
    );
    expect(formatJournalctlSinceUtc(new Date('2026-12-11T11:45:12.345Z'))).toBe(
      '2026-12-11 11:45:12.345000 UTC',
    );

    for (const invalid of [
      '',
      '0s',
      '-5m',
      '2026-02-31T00:00:00Z',
      '2026-12-11T12:00:00',
      'yesterday',
      '15m; rm -rf /',
      '99999d',
    ]) {
      expect(parseLogSinceInstant(invalid, now)).toBeNull();
      expect(isValidLogSinceQuery(invalid)).toBe(false);
    }
  });

  test('extracts timestamps from NDJSON and ISO-prefixed lines and filters multiline entries', () => {
    expect(
      extractLogLineTimestamp('{"ts":"2026-12-11T12:00:01.250Z","level":"info"}'),
    ).toBe('2026-12-11T12:00:01.250Z');
    expect(extractLogLineTimestamp('{"time":1796990402000,"msg":"ok"}')).toBe(
      new Date(1796990402000).toISOString(),
    );
    expect(extractLogLineTimestamp('[2026-12-11T12:00:03Z] booted')).toBe(
      '2026-12-11T12:00:03.000Z',
    );
    expect(extractLogLineTimestamp('plain text line')).toBeNull();
    expect(extractLogLineTimestamp('{malformed json')).toBeNull();

    const entries = [
      { ts: '2026-12-11T11:00:00.000Z', line: '{"level":"error","msg":"old"}' },
      { ts: null, line: '  at oldStack (file.ts:1)' },
      { ts: '2026-12-11T11:55:00.000Z', line: '{"level":"error","msg":"[WS] fresh"}' },
      { ts: null, line: '  at freshStack (file.ts:2)' },
    ];
    const windowed = filterLogEntries({
      entries,
      sinceMs: Date.parse('2026-12-11T11:50:00.000Z'),
    });
    expect(windowed.map((entry) => entry.line)).toEqual([
      '{"level":"error","msg":"[WS] fresh"}',
      '  at freshStack (file.ts:2)',
    ]);
    const matched = filterLogEntries({
      entries: windowed,
      match: '[WS] fresh',
    });
    expect(matched.map((entry) => entry.line)).toEqual([
      '{"level":"error","msg":"[WS] fresh"}',
    ]);
  });

  test('parses journalctl JSON output including binary MESSAGE arrays without syslog headers', () => {
    const t1 = Date.parse('2026-12-11T12:10:00.123Z');
    const t2 = Date.parse('2026-12-11T12:10:05.000Z');
    const stdout = [
      '-- No entries --',
      journalJsonLine({
        tsMs: t1,
        message: '{"level":"info","msg":"started"}',
        cursor: 'cur-1',
      }),
      journalJsonLine({
        tsMs: t2,
        message: Array.from(encoder.encode('binary-safe payload')),
        cursor: 'cur-2',
      }),
      'not-json-diagnostic',
      '-- cursor: cur-tail',
    ].join('\n');
    const parsed = parseJournalJsonOutput(stdout);
    expect(parsed.tailCursor).toBe('cur-tail');
    expect(parsed.entries).toEqual([
      {
        ts: '2026-12-11T12:10:00.123Z',
        line: '{"level":"info","msg":"started"}',
        cursor: 'cur-1',
      },
      {
        ts: '2026-12-11T12:10:05.000Z',
        line: 'binary-safe payload',
        cursor: 'cur-2',
      },
    ]);
  });
});

describe('systemd default driver journal JSON reader', () => {
  test('reads clean JSON payloads with --since, --match, empty window cursor probe, and systemd 249 empty namespace', async () => {
    const calls: string[][] = [];
    const t1 = Date.parse('2026-12-11T12:01:00.000Z');
    const t2 = Date.parse('2026-12-11T12:02:00.000Z');
    const t3 = Date.parse('2026-12-11T12:03:00.000Z');
    const capture: StageCapture = async (input) => {
      calls.push([...input.args]);
      if (input.args.includes('--namespace=empty-ns')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'No journal files were found.\n',
        };
      }
      if (input.args.includes('--lines') && input.args.includes('0')) {
        return {
          exitCode: 0,
          stdout: '-- No entries --\n-- cursor: anchor-cursor\n',
          stderr: '',
        };
      }
      if (input.args.includes('2099-01-01 00:00:00.000000 UTC')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (input.args.some((arg) => arg.startsWith('--grep='))) {
        // What journalctl answers a search with: the newest matches, newest first (`--reverse`).
        return {
          exitCode: 0,
          stdout: [
            journalJsonLine({
              tsMs: t3,
              message: '{"level":"error","msg":"boom-2"}',
              cursor: 'c3',
            }),
            '-- cursor: c3',
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: [
          journalJsonLine({
            tsMs: t1,
            message: '{"level":"info","msg":"ok"}',
            cursor: 'c1',
          }),
          journalJsonLine({
            tsMs: t2,
            message: '{"level":"error","msg":"boom"}',
            cursor: 'c2',
          }),
          journalJsonLine({
            tsMs: t3,
            message: '{"level":"error","msg":"boom-2"}',
            cursor: 'c3',
          }),
          '-- cursor: c3',
        ].join('\n'),
        stderr: '',
      };
    };

    const driver = createDefaultHostAppsDriver({ capture });
    const filtered = await driver.journal(
      'demo-api-dev.service',
      1,
      undefined,
      undefined,
      {
        since: '2026-12-11T12:00:00Z',
        match: '"level":"error"',
      },
    );
    expect(filtered).toEqual({
      status: 'ok',
      lines: ['{"level":"error","msg":"boom-2"}'],
      entries: [
        { ts: '2026-12-11T12:03:00.000Z', line: '{"level":"error","msg":"boom-2"}' },
      ],
      cursor: 'c3',
    });
    expect(calls[0]).toContain('--output=json');
    expect(calls[0]).toContain('--output-fields=MESSAGE');
    expect(calls[0]).toContain('--since');
    expect(calls[0]).toContain('2026-12-11 12:00:00.000000 UTC');
    // The window is searched by journalctl itself: --lines bounds what is found, not what is read.
    expect(calls[0]).toContain('--case-sensitive=true');
    expect(calls[0]).toContain('--grep="level":"error"');
    expect(calls[0]).toContain('--reverse');
    expect(calls[0]?.[(calls[0]?.indexOf('--lines') ?? -2) + 1]).toBe('1');

    const emptyWindow = await driver.journal(
      'demo-api-dev.service',
      5,
      undefined,
      undefined,
      { since: '2099-01-01T00:00:00Z' },
    );
    expect(emptyWindow).toEqual({
      status: 'ok',
      lines: [],
      entries: [],
      cursor: 'anchor-cursor',
    });

    const emptyNs = await driver.journal(
      'demo-api-dev.service',
      5,
      undefined,
      'empty-ns',
    );
    expect(emptyNs).toEqual({
      status: 'ok',
      lines: [],
      entries: [],
      cursor: null,
    });
  });
});

describe('devkit apps logs for Linux systemd dev-stand and quick-run targets', () => {
  test('resolves 4-part selector, alias/process, quick-run alias, --since, --match, cursors, and fails closed on ambiguity and unknown targets', async () => {
    const root = await tempRoot('apps-logs-systemd-');
    const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
    const etcDir = path.join(root, 'etc/stitchdevkit');
    const unitDir = path.join(root, 'etc/systemd/system');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });

    const catalogFile = path.join(stateRoot, 'catalog.json');
    const profileFile = path.join(etcDir, 'profile.json');
    const projectRoot = await createProjectWithPassport(root, 'voice-lab');
    const quickRunDir = path.join(root, 'quick-runner');
    await mkdir(quickRunDir, { recursive: true });

    await writeFile(
      path.join(unitDir, 'voice-lab-backend-dev.service'),
      renderOwnedUnit('voice-lab-core-dev', 'backend', projectRoot),
    );
    await writeFile(
      path.join(unitDir, 'voice-lab-worker-dev.service'),
      renderOwnedUnit('voice-lab-core-dev', 'worker', projectRoot),
    );
    const renderedQuickRun = renderQuickRunUnit({
      name: 'helper-sync',
      cwd: quickRunDir,
      declaredExecutable: '/usr/local/bin/bun',
      resolvedExecutable: '/usr/local/bin/bun',
      args: ['run', 'sync'],
      env: {},
      envFile: null,
      environmentPlace: '/var/lib/devkit/quick-run-environment/probe',
      port: null,
      user: 'fixture-user',
      group: 'fixture-user',
      memoryMb: 256,
      cpuPercent: 50,
      restart: 'always',
    });
    await writeFile(
      path.join(unitDir, renderedQuickRun.unit),
      renderedQuickRun.contents,
      'utf8',
    );

    const tOld = Date.parse('2026-12-11T11:30:00.000Z');
    const tNew1 = Date.parse('2026-12-11T11:55:00.000Z');
    const tNew2 = Date.parse('2026-12-11T11:58:00.000Z');
    const seenJournalCalls: Array<{ unit: string; since?: string; cursor?: string }> = [];

    const capture: StageCapture = async (input) => {
      const unitIndex = input.args.indexOf('--unit');
      const unit = unitIndex >= 0 ? (input.args[unitIndex + 1] ?? '') : '';
      const sinceIndex = input.args.indexOf('--since');
      const sinceArg = sinceIndex >= 0 ? input.args[sinceIndex + 1] : undefined;
      const cursorIndex = input.args.indexOf('--after-cursor');
      const cursorArg = cursorIndex >= 0 ? input.args[cursorIndex + 1] : undefined;
      seenJournalCalls.push({
        unit,
        ...(sinceArg !== undefined ? { since: sinceArg } : {}),
        ...(cursorArg !== undefined ? { cursor: cursorArg } : {}),
      });
      if (unit === 'helper-sync.service') {
        return {
          exitCode: 0,
          stdout: [
            journalJsonLine({
              tsMs: tNew2,
              message: '{"level":"info","msg":"sync complete"}',
              cursor: 'qr-1',
            }),
            '-- cursor: qr-1',
          ].join('\n'),
          stderr: '',
        };
      }
      const allLines = [
        {
          tsMs: tOld,
          message: '{"ts":"2026-12-11T11:30:00.000Z","level":"error","msg":"stale"}',
          cursor: 'b-1',
        },
        {
          tsMs: tNew1,
          message: '{"ts":"2026-12-11T11:55:00.000Z","level":"info","msg":"health ok"}',
          cursor: 'b-2',
        },
        {
          tsMs: tNew2,
          message: '{"ts":"2026-12-11T11:58:00.000Z","level":"error","msg":"db timeout"}',
          cursor: 'b-3',
        },
      ];
      const filteredByCursor =
        cursorArg === 'b-3'
          ? [
              {
                tsMs: Date.parse('2026-12-11T11:59:00.000Z'),
                message:
                  '{"ts":"2026-12-11T11:59:00.000Z","level":"info","msg":"recovered"}',
                cursor: 'b-4',
              },
            ]
          : allLines;
      const sinceMs =
        sinceArg !== undefined
          ? Date.parse(sinceArg.replace(' UTC', 'Z').replace(' ', 'T'))
          : null;
      const emitted =
        sinceMs !== null && Number.isFinite(sinceMs)
          ? filteredByCursor.filter((entry) => entry.tsMs >= sinceMs)
          : filteredByCursor;
      const tail = emitted.at(-1)?.cursor ?? cursorArg;
      return {
        exitCode: 0,
        stdout: [
          ...emitted.map(journalJsonLine),
          ...(tail ? [`-- cursor: ${tail}`] : []),
        ].join('\n'),
        stderr: '',
      };
    };

    let now = new Date('2026-12-11T12:00:00.000Z');
    const driver = createDefaultHostAppsDriver({ capture });
    const baseOperator = createHostAppsOperator({
      catalogFile,
      driver,
      now: () => now,
    });
    const operator = withSystemdDevStandsObservation(baseOperator, {
      profileFile,
      systemdUnitDir: unitDir,
      catalogFile,
      stateRoot,
      driver,
      now: () => now,
    });

    // 1. Full 4-part selector + --since + --match via CLI
    let stdout = '';
    expect(
      await runHostAppsCli({
        args: [
          'logs',
          'voice-lab/voice-lab-core-dev/development/backend',
          '-n',
          '5',
          '--since',
          '15m',
          '--match',
          '"level":"error"',
          '--json',
        ],
        isTTY: false,
        operator,
        write: (value) => {
          stdout += value;
        },
      }),
    ).toBe(0);
    const first = JSON.parse(stdout);
    expect(first.schema).toBe('host-apps-log-slice/v1');
    expect(first.status).toBe('ok');
    expect(first.target).toBe('voice-lab/voice-lab-core-dev/development/backend');
    expect(first.unit).toBe('voice-lab-backend-dev.service');
    expect(first.lines).toEqual([
      '{"ts":"2026-12-11T11:58:00.000Z","level":"error","msg":"db timeout"}',
    ]);
    expect(first.entries).toEqual([
      {
        ts: '2026-12-11T11:58:00.000Z',
        line: '{"ts":"2026-12-11T11:58:00.000Z","level":"error","msg":"db timeout"}',
      },
    ]);
    expect(seenJournalCalls[0]?.since).toBe('2026-12-11 11:45:00.000000 UTC');

    // 2. Short alias/process selector + cursor resume
    const resumed = await operator.logSlice(
      'voice-lab-core-dev/backend',
      5,
      first.cursor,
    );
    expect(resumed.status).toBe('ok');
    if (resumed.status !== 'ok') throw new Error('expected ok resumed slice');
    expect(resumed.lines).toEqual([
      '{"ts":"2026-12-11T11:59:00.000Z","level":"info","msg":"recovered"}',
    ]);

    // 3. Cursor identity-bound across roles
    const crossRole = await operator.logSlice(
      'voice-lab-core-dev/worker',
      5,
      first.cursor,
    );
    expect(crossRole).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'identity-changed',
    });

    // 4. Bare alias on multi-role stand is ambiguous
    const ambiguous = await operator.logSlice('voice-lab-core-dev', 5);
    expect(ambiguous).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'ambiguous-target',
    });

    // 5. Ad-hoc process resolved by 4-part selector, alias/process, AND unique alias
    for (const selectorForm of [
      'helper-sync/helper-sync/local/helper-sync',
      'helper-sync/helper-sync',
      'helper-sync',
    ]) {
      const quickSlice = await operator.logSlice(selectorForm, 5);
      expect(quickSlice.status).toBe('ok');
      if (quickSlice.status !== 'ok') throw new Error('expected ok quick-run slice');
      expect(quickSlice.unit).toBe('helper-sync.service');
      expect(quickSlice.lines).toEqual(['{"level":"info","msg":"sync complete"}']);
    }

    // 6. Negative control: nonexistent target returns target-unavailable and exit 1
    let missingOut = '';
    expect(
      await runHostAppsCli({
        args: ['logs', 'missing/stand/development/api', '--lines', '5', '--json'],
        isTTY: false,
        operator,
        write: (value) => {
          missingOut += value;
        },
      }),
    ).toBe(1);
    expect(JSON.parse(missingOut)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'target-unavailable',
    });

    // 7. Invalid --since refused by CLI validation and operator API
    let badOut = '';
    let badErr = '';
    expect(
      await runHostAppsCli({
        args: ['logs', 'helper-sync', '--since', 'not-a-window', '--json'],
        isTTY: false,
        operator,
        write: (value) => {
          badOut += value;
        },
        stderr: (value) => {
          badErr += value;
        },
      }),
    ).not.toBe(0);
    expect(badOut).toBe('');
    expect(badErr.length).toBeGreaterThan(0);
    expect(
      await operator.logSlice('helper-sync', 5, undefined, { since: 'not-a-window' }),
    ).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'invalid-query',
    });

    // 8. Cursor expires after TTL
    now = new Date(now.getTime() + 16 * 60 * 1_000);
    expect(
      await operator.logSlice('voice-lab-core-dev/backend', 5, first.cursor),
    ).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'expired',
    });
  });
});

describe('devkit apps logs for macOS launchd dev-stand and quick-run targets', () => {
  test('reads LaunchAgent log files with --since, --match, cursor resume, absent-to-created transition, symlink refusal, and unknown-target negative control', async () => {
    const root = await tempRoot('apps-logs-launchd-');
    const stateRoot = path.join(root, 'state');
    const agentsDir = path.join(root, 'LaunchAgents');
    const logsDir = path.join(root, 'Logs');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const catalogFile = path.join(stateRoot, 'catalog.json');
    const projectRoot = await createProjectWithPassport(root, 'studio-app');
    const apiLogPath = path.join(logsDir, 'studio-api.log');
    const quickRunLogPath = path.join(logsDir, 'bg-worker.log');
    const absentLogPath = path.join(logsDir, 'fresh-agent.log');
    const symlinkLogPath = path.join(logsDir, 'linked-agent.log');
    const outsideSecret = path.join(root, 'secret.log');
    await writeFile(outsideSecret, 'top-secret\n', 'utf8');
    await symlink(outsideSecret, symlinkLogPath);

    await writeFile(
      apiLogPath,
      [
        '{"ts":"2026-12-11T11:00:00.000Z","level":"error","msg":"too old"}',
        '{"ts":"2026-12-11T11:50:00.000Z","level":"info","msg":"ready"}',
        '{"ts":"2026-12-11T11:55:00.000Z","level":"error","msg":"err-1"}',
        '  at handler (api.ts:42)',
        '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"err-2"}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      quickRunLogPath,
      '{"ts":"2026-12-11T10:00:00.000Z","level":"info","msg":"ancient"}\n',
      'utf8',
    );
    const oldDate = new Date('2026-12-11T10:05:00.000Z');
    await utimes(quickRunLogPath, oldDate, oldDate);

    await writeLaunchdDevStandFixture({
      agentsDir,
      standId: 'studio-dev',
      role: 'api',
      unit: 'studio-api-dev.service',
      projectRoot,
      logPath: apiLogPath,
    });
    await writeLaunchdQuickRunFixture({
      agentsDir,
      name: 'bg-worker',
      cwd: projectRoot,
      logPath: quickRunLogPath,
    });
    await writeLaunchdQuickRunFixture({
      agentsDir,
      name: 'fresh-agent',
      cwd: projectRoot,
      logPath: absentLogPath,
    });
    await writeLaunchdQuickRunFixture({
      agentsDir,
      name: 'linked-agent',
      cwd: projectRoot,
      logPath: symlinkLogPath,
    });

    const now = new Date('2026-12-11T12:00:00.000Z');
    const baseOperator = createHostAppsOperator({
      catalogFile,
      now: () => now,
    });
    const operator = withLaunchdDevStandsObservation(baseOperator, {
      launchdAgentsDir: agentsDir,
      catalogFile,
      stateRoot,
      now: () => now,
    });

    // 1. Dev-stand LaunchAgent via 4-part selector + --since + --match
    const apiSlice = await operator.logSlice(
      'studio-app/studio-dev/development/api',
      10,
      undefined,
      { since: '15m', match: '"level":"error"' },
    );
    expect(apiSlice.status).toBe('ok');
    if (apiSlice.status !== 'ok') throw new Error('expected ok launchd api slice');
    expect(apiSlice.target).toBe('studio-app/studio-dev/development/api');
    expect(apiSlice.unit).toBe('com.stitchdevkit.dev.studio-api-dev');
    expect(apiSlice.lines).toEqual([
      '{"ts":"2026-12-11T11:55:00.000Z","level":"error","msg":"err-1"}',
      '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"err-2"}',
    ]);
    expect(apiSlice.entries).toEqual([
      {
        ts: '2026-12-11T11:55:00.000Z',
        line: '{"ts":"2026-12-11T11:55:00.000Z","level":"error","msg":"err-1"}',
      },
      {
        ts: '2026-12-11T11:57:00.000Z',
        line: '{"ts":"2026-12-11T11:57:00.000Z","level":"error","msg":"err-2"}',
      },
    ]);

    // 2. Append 2 more matching lines and paginate with cursor + lines=1 without skipping
    await appendFile(
      apiLogPath,
      [
        '{"ts":"2026-12-11T11:58:00.000Z","level":"info","msg":"skip-me"}',
        '{"ts":"2026-12-11T11:59:00.000Z","level":"error","msg":"err-3"}',
        '{"ts":"2026-12-11T11:59:30.000Z","level":"error","msg":"err-4"}',
        '',
      ].join('\n'),
      'utf8',
    );
    const page1 = await operator.logSlice('studio-dev/api', 1, apiSlice.cursor, {
      match: '"level":"error"',
    });
    expect(page1.status).toBe('ok');
    if (page1.status !== 'ok') throw new Error('expected ok page1');
    expect(page1.lines).toEqual([
      '{"ts":"2026-12-11T11:59:00.000Z","level":"error","msg":"err-3"}',
    ]);
    const page2 = await operator.logSlice('studio-dev/api', 1, page1.cursor, {
      match: '"level":"error"',
    });
    expect(page2.status).toBe('ok');
    if (page2.status !== 'ok') throw new Error('expected ok page2');
    expect(page2.lines).toEqual([
      '{"ts":"2026-12-11T11:59:30.000Z","level":"error","msg":"err-4"}',
    ]);

    // 3. Old file skipped cleanly by --since via mtimeMs
    const oldSkipped = await operator.logSlice('bg-worker', 5, undefined, {
      since: '15m',
    });
    expect(oldSkipped.status).toBe('ok');
    if (oldSkipped.status !== 'ok') throw new Error('expected ok mtime-filtered slice');
    expect(oldSkipped.lines).toEqual([]);
    expect(oldSkipped.entries).toEqual([]);

    // 4. Absent log file returns empty ok, then reads from byte 0 once created
    const beforeCreate = await operator.logSlice('fresh-agent', 5);
    expect(beforeCreate.status).toBe('ok');
    if (beforeCreate.status !== 'ok') throw new Error('expected ok empty launchd slice');
    expect(beforeCreate.lines).toEqual([]);
    await writeFile(absentLogPath, 'first-line\nsecond-line\n', 'utf8');
    const afterCreate = await operator.logSlice('fresh-agent', 5, beforeCreate.cursor);
    expect(afterCreate.status).toBe('ok');
    if (afterCreate.status !== 'ok') throw new Error('expected ok post-create slice');
    expect(afterCreate.lines).toEqual(['first-line', 'second-line']);

    // 5. Symlinked log path fails closed
    expect(await operator.logSlice('linked-agent', 5)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'source-unavailable',
    });

    // 6. Negative control: unknown target
    expect(await operator.logSlice('unknown-launchd/process', 5)).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'unavailable',
      reason: 'target-unavailable',
    });
  });
});

describe('devkit dev logs --since --match --json', () => {
  test('emits structured syslog-free JSON on Linux and macOS and refuses invalid flag combinations', async () => {
    const root = await tempRoot('dev-logs-json-');
    const projectRoot = path.join(root, 'demo-app');
    const logRoot = path.join(root, 'launchd-logs');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(logRoot, 'dev', 'demo-stand'), { recursive: true });
    await writeFile(
      path.join(projectRoot, 'devkit.dev.ts'),
      [
        'export default {',
        "  id: 'demo-stand',",
        "  slice: 'dev-stands.slice',",
        '  roles: [',
        "    { id: 'api', unit: 'demo-stand-api.service', command: { executable: 'bun', args: ['run', 'api'] }, memoryMb: 256, memoryPause: { mode: 'keep', reason: 'api' } },",
        '  ],',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const t1 = Date.parse('2026-12-11T12:00:01.000Z');
    const t2 = Date.parse('2026-12-11T12:00:05.000Z');
    const capturedArgs: string[][] = [];
    const baseDriver: DevStandHostDriver = {
      platform: 'linux',
      homeDir: root,
      retirePreviousBundle: async () => {},
      signedLaunchdLauncher: async () => {
        throw new Error('a Linux host starts no LaunchAgent');
      },
      systemdUnitDir: path.join(root, 'systemd'),
      vendorUnitDirs: [],
      launchdAgentsDir: path.join(root, 'agents'),
      launchdLogRoot: logRoot,
      policyDir: path.join(root, 'policy'),
      stateRoot: path.join(root, 'state'),
      effectiveUid: () => 1000,
      which: () => '/usr/local/bin/bun',
      lookupPasswd: async () => ({ name: 'fixture-user', uid: 1000, gid: 1000 }),
      lookupGroup: async () => ({ name: 'fixture-user', gid: 1000 }),
      previewIdentity: () => ({ user: 'fixture-user', group: 'fixture-user' }),
      runSystemctl: async () => cmdOutcome(0),
      showUnits: async () => new Map(),
      runJournalctlCapture: async (args) => {
        capturedArgs.push([...args]);
        return cmdOutcome(
          0,
          [
            journalJsonLine({
              tsMs: t1,
              message: '{"level":"info","msg":"started"}',
              cursor: 'd1',
            }),
            journalJsonLine({
              tsMs: t2,
              message: '{"level":"error","msg":"failed"}',
              cursor: 'd2',
            }),
          ].join('\n'),
        );
      },
      runJournalctlFollow: async () => 0,
      runLaunchctl: async () => cmdOutcome(0),
      readLaunchdProcessMetrics: async () => ({
        memoryCurrentBytes: null,
        startedAt: null,
        cpuUsageNSec: null,
      }),
      followLogFiles: async () => 0,
      readMemoryPauses: async () => ({
        status: 'unmanaged',
        observedAt: '2026-12-11T12:00:00.000Z',
      }),
      probePort: async () => 'free',
      listeningPorts: async () => [],
      listeningPortsForPid: async () => [],
      probeHttp: async () => ({ ok: true, status: 200 }),
    };

    const linuxOut: string[] = [];
    expect(
      await runDevkitDev({
        cwd: projectRoot,
        args: [
          'logs',
          'api',
          '-n',
          '5',
          '--since',
          '2026-12-11T12:00:00Z',
          '--match',
          '"level":"error"',
          '--json',
        ],
        driver: baseDriver,
        write: (line) => {
          linuxOut.push(line);
        },
        skipDevkitCheck: true,
      }),
    ).toBe(0);
    const linuxJson = JSON.parse(linuxOut.join('\n'));
    expect(linuxJson).toEqual({
      id: 'demo-stand',
      units: ['demo-stand-api.service'],
      lines: ['{"level":"error","msg":"failed"}'],
      entries: [
        { ts: '2026-12-11T12:00:05.000Z', line: '{"level":"error","msg":"failed"}' },
      ],
    });
    expect(capturedArgs[0]).toContain('--output=json');
    expect(capturedArgs[0]).toContain('--since');

    // macOS launchd path
    const darwinLogPath = devStandLaunchdLogPath(logRoot, 'demo-stand', 'api');
    await mkdir(path.dirname(darwinLogPath), { recursive: true });
    await writeFile(
      darwinLogPath,
      [
        '{"ts":"2026-12-11T11:00:00.000Z","level":"error","msg":"old"}',
        '{"ts":"2026-12-11T12:00:05.000Z","level":"error","msg":"mac-err"}',
        '',
      ].join('\n'),
      'utf8',
    );
    const darwinOut: string[] = [];
    expect(
      await runDevkitDev({
        cwd: projectRoot,
        args: [
          'logs',
          'api',
          '--since',
          '2026-12-11T12:00:00Z',
          '--match',
          'mac-err',
          '--json',
        ],
        driver: { ...baseDriver, platform: 'darwin' },
        write: (line) => {
          darwinOut.push(line);
        },
        skipDevkitCheck: true,
      }),
    ).toBe(0);
    expect(JSON.parse(darwinOut.join('\n'))).toEqual({
      id: 'demo-stand',
      units: ['demo-stand-api.service'],
      lines: ['{"ts":"2026-12-11T12:00:05.000Z","level":"error","msg":"mac-err"}'],
      entries: [
        {
          ts: '2026-12-11T12:00:05.000Z',
          line: '{"ts":"2026-12-11T12:00:05.000Z","level":"error","msg":"mac-err"}',
        },
      ],
    });

    await expect(
      runDevkitDev({
        cwd: projectRoot,
        args: ['logs', 'api', '--follow', '--json'],
        driver: baseDriver,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow(DevStandRunnerRefusal);
    await expect(
      runDevkitDev({
        cwd: projectRoot,
        args: ['logs', 'api', '--since', 'invalid-window'],
        driver: baseDriver,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow(DevStandRunnerRefusal);
  });
});
