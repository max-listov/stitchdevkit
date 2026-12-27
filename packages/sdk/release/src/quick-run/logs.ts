import { commandText } from '../../../src/command.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  journalSearchFoundNothing,
} from '../dev-stand/host-driver.ts';
import {
  formatJournalctlSinceUtc,
  journalctlNewestMatchesArgs,
  parseLogSinceInstant,
} from '../host-apps/log-query.ts';
import {
  flushLaunchdLogFile,
  searchLaunchdLog,
} from '../supervisor/launchd-log-maintenance.ts';
import { readLaunchdLogTail } from '../supervisor/launchd-managed-inspect.ts';
import { QuickRunRefusal } from './contract.ts';
import {
  loadOwnedQuickRunUnit,
  mapLaunchdRefusal,
  quickRunLaunchdLogPath,
  requireQuickRunSystemctlZero,
} from './observe.ts';
import { assertQuickRunSupportedHost } from './preflight.ts';

/** Result of `logsQuickRun`. */
export interface LogsQuickRunResult {
  name: string;
  unit: string;
  followed: boolean;
  exitCode: number;
  output: string;
  flushed?: boolean;
  flushedBytes?: number;
}

function validateLogFilters(input: {
  since?: string;
  match?: string;
  follow?: boolean;
  flush?: boolean;
  platform: NodeJS.Platform;
  now: Date;
}): { sinceInstant: Date | null; match: string | undefined } {
  if (input.flush) {
    if (input.follow || input.since !== undefined || input.match !== undefined) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--flush cannot be combined with --follow, --since, or --match',
      );
    }
    if (input.platform !== 'darwin') {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--flush is only supported for file-backed macOS LaunchAgent logs; Linux process logs live in journald and are managed by systemd-journald',
      );
    }
  }
  let sinceInstant: Date | null = null;
  if (input.since !== undefined) {
    sinceInstant = parseLogSinceInstant(input.since, input.now);
    if (sinceInstant === null) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `--since must be an ISO-8601 instant with timezone or compact duration (e.g. 15m, 1h, 2d): ${input.since}`,
      );
    }
  }
  if (input.match !== undefined) {
    if (input.match.length === 0 || /[\0\r\n]/.test(input.match)) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--match must be a non-empty single-line literal substring',
      );
    }
  }
  if (input.follow) {
    if (input.match !== undefined) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--follow cannot be combined with --match',
      );
    }
    if (input.platform === 'darwin' && input.since !== undefined) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        '--follow cannot be combined with --since on macOS file-backed logs',
      );
    }
  }
  return { sinceInstant, match: input.match };
}

function splitOutputLines(raw: string): { lines: string[]; trailingNewline: boolean } {
  if (raw.length === 0) return { lines: [], trailingNewline: false };
  const trailingNewline = raw.endsWith('\n');
  const trimmed = trailingNewline ? raw.slice(0, -1) : raw;
  return { lines: trimmed.length === 0 ? [] : trimmed.split('\n'), trailingNewline };
}

/**
 * Read, filter, follow, or (on macOS) flush logs for one named ad-hoc process
 * (`journalctl` on Linux, rotated log files on macOS).
 */
export async function logsQuickRun(input: {
  name: string;
  lines?: number;
  follow?: boolean;
  since?: string;
  match?: string;
  flush?: boolean;
  driver?: DevStandHostDriver;
}): Promise<LogsQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'logs');
  const lines = input.lines ?? 100;
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10_000) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--lines must be an integer between 1 and 10000: ${lines}`,
    );
  }
  const now = (driver.now ?? (() => new Date()))();
  const { sinceInstant, match } = validateLogFilters({
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.match !== undefined ? { match: input.match } : {}),
    ...(input.follow !== undefined ? { follow: input.follow } : {}),
    ...(input.flush !== undefined ? { flush: input.flush } : {}),
    platform: driver.platform,
    now,
  });

  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });

  if (driver.platform === 'darwin') {
    const logPath =
      owned.logPath ??
      quickRunLaunchdLogPath(driver.launchdLogRoot, owned.ownership.name);
    if (input.flush) {
      const outcome = await flushLaunchdLogFile(logPath);
      if (outcome.status === 'flushed' || outcome.status === 'absent') {
        return {
          name: owned.ownership.name,
          unit: owned.unit,
          followed: false,
          exitCode: 0,
          output: '',
          flushed: true,
          flushedBytes: outcome.status === 'flushed' ? outcome.previousBytes : 0,
        };
      }
      const detail =
        outcome.status === 'failed'
          ? outcome.detail
          : outcome.status === 'busy'
            ? `${logPath} is locked by an active log maintenance operation`
            : `${logPath} was skipped (${outcome.reason})`;
      throw new QuickRunRefusal('quick-run-command-failed', `flush failed: ${detail}`);
    }
    if (input.follow) {
      const exitCode = await driver.followLogFiles([logPath], lines);
      return {
        name: owned.ownership.name,
        unit: owned.unit,
        followed: true,
        exitCode,
        output: '',
      };
    }
    const filtered = sinceInstant !== null || match !== undefined;
    if (!filtered) {
      let rawOutput: string;
      try {
        rawOutput = await readLaunchdLogTail(logPath, lines);
      } catch (error) {
        mapLaunchdRefusal(error);
      }
      return {
        name: owned.ownership.name,
        unit: owned.unit,
        followed: false,
        exitCode: 0,
        output: rawOutput,
      };
    }
    let kept: Awaited<ReturnType<typeof searchLaunchdLog>>;
    try {
      kept = await searchLaunchdLog(
        logPath,
        lines,
        sinceInstant !== null ? sinceInstant.getTime() : undefined,
        match,
      );
    } catch (error) {
      mapLaunchdRefusal(error);
    }
    const output =
      kept.length === 0 ? '' : `${kept.map((entry) => entry.line).join('\n')}\n`;
    return {
      name: owned.ownership.name,
      unit: owned.unit,
      followed: false,
      exitCode: 0,
      output,
    };
  }

  const unitArgs = ['-u', owned.unit];
  const sinceArgs =
    sinceInstant !== null ? ['--since', formatJournalctlSinceUtc(sinceInstant)] : [];
  if (input.follow) {
    const exitCode = await driver.runJournalctlFollow([
      '-n',
      String(lines),
      '-f',
      ...sinceArgs,
      ...unitArgs,
    ]);
    return {
      name: owned.ownership.name,
      unit: owned.unit,
      followed: true,
      exitCode,
      output: '',
    };
  }
  const matchArgs = match !== undefined ? journalctlNewestMatchesArgs(match) : [];
  const outcome = await driver.runJournalctlCapture([
    '-n',
    String(lines),
    ...sinceArgs,
    ...matchArgs,
    ...unitArgs,
  ]);
  const foundNothing = match !== undefined && journalSearchFoundNothing(outcome);
  if (!foundNothing) requireQuickRunSystemctlZero(outcome, `journalctl -u ${owned.unit}`);
  /* In place of entries journalctl prints `-- No entries --`, which is no line of the process. */
  let output = foundNothing
    ? ''
    : commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  if (match !== undefined && output.length > 0) {
    const { lines: reversed, trailingNewline } = splitOutputLines(output);
    output =
      reversed.length === 0
        ? ''
        : `${reversed.reverse().join('\n')}${trailingNewline ? '\n' : ''}`;
  }
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    followed: false,
    exitCode: 0,
    output,
  };
}
