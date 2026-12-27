import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { startSystemdUnit } from '../adapters/systemd-unit-start.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import {
  isJournalctlEmptyNamespaceExit,
  isJournalctlNoMatchExit,
  journalCursorOf,
} from '../foreign-text/journalctl.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../foreign-text/systemctl.ts';
import { verifyInstalledNodeRuntimeLauncher } from '../runtime/node-runtime-store.ts';
import { launchedFile } from '../supervisor/named-launcher-files.ts';
import type { HostAppsDriver, HostAppsSystemdObservation } from './driver-contract.ts';
import {
  formatJournalctlSinceUtc,
  journalctlNewestMatchesArgs,
  parseJournalJsonOutput,
  parseLogSinceInstant,
} from './log-query.ts';
import { TIMER_OBSERVATION_PROPERTIES, timerObservation } from './scheduled-row.ts';
import {
  nullableInteger,
  primaryExecStartPath,
  SYSTEMD_OBSERVATION_PROPERTIES,
  systemdDurationUsec,
  systemdEffectiveBindingMatches,
  systemdManagedPolicyMatches,
  systemdObservation,
} from './systemd-observation.ts';

async function verifyBootLauncher(input: {
  unit: string;
  executable: string;
  launcherSha256?: string;
}): Promise<boolean> {
  if (input.launcherSha256 === undefined) return true;
  // tolerates: a missing, symlinked, or tampered node runtime launcher; the boot proof is then false, the refusing answer.
  return verifyInstalledNodeRuntimeLauncher({
    executable: input.executable,
    expectedSha256: input.launcherSha256,
    subject: input.unit,
  })
    .then(() => true)
    .catch(() => false);
}

async function readSystemdJournal(
  capture: StageCapture,
  unit: string,
  lines: number,
  cursor?: string,
  namespace?: string,
  options: Parameters<HostAppsDriver['journal']>[4] = {},
): ReturnType<HostAppsDriver['journal']> {
  const sinceInstant =
    options.since !== undefined ? parseLogSinceInstant(options.since) : null;
  if (options.since !== undefined && sinceInstant === null) {
    return { status: 'unavailable' };
  }
  const match =
    options.match !== undefined && options.match.length > 0 ? options.match : undefined;
  const sinceMs = sinceInstant !== null ? sinceInstant.getTime() : undefined;
  /* A window is searched by journalctl itself; a page after a cursor is scanned and filtered here. */
  const grep = match !== undefined && !cursor;
  const hasPostFilter =
    (match !== undefined && !grep) || (cursor !== undefined && sinceMs !== undefined);
  const scanLines = hasPostFilter ? Math.max(lines, 5_000) : Math.max(1, lines);
  const readOptions = {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  const result = await capture({
    command: 'journalctl',
    args: [
      ...(namespace ? [`--namespace=${namespace}`] : []),
      '--unit',
      unit,
      '--no-pager',
      '--output=json',
      '--output-fields=MESSAGE',
      '--show-cursor',
      ...(!cursor && sinceInstant !== null
        ? ['--since', formatJournalctlSinceUtc(sinceInstant)]
        : []),
      ...(grep && match !== undefined ? journalctlNewestMatchesArgs(match) : []),
      '--lines',
      String(scanLines),
      ...(cursor ? ['--after-cursor', cursor] : []),
    ],
    cwd: '/',
    pathPolicy: 'bounded-system',
    ...readOptions,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: {
      capture: { maxBytes: 8 * STAGE_OUTPUT_MAX_BYTES, trim: false },
      exit: 'judge',
    },
  });
  const matchedNothing =
    (grep || cursor !== undefined) && isJournalctlNoMatchExit(result);
  if (result.exitCode !== 0 && !matchedNothing) {
    if (namespace && isJournalctlEmptyNamespaceExit(result)) {
      return { status: 'ok', lines: [], entries: [], cursor: cursor ?? null };
    }
    return cursor ? { status: 'gap' } : { status: 'unavailable' };
  }
  const read = parseJournalJsonOutput(result.stdout);
  const parsed = grep ? { ...read, entries: read.entries.toReversed() } : read;
  const filtered = hasPostFilter
    ? parsed.entries.filter((entry) => {
        if (match !== undefined && !entry.line.includes(match)) return false;
        if (sinceMs !== undefined && entry.ts !== null) {
          const entryMs = Date.parse(entry.ts);
          if (!Number.isNaN(entryMs) && entryMs < sinceMs) return false;
        }
        return true;
      })
    : parsed.entries;
  const selected = cursor ? filtered.slice(0, lines) : filtered.slice(-lines);
  let nextCursor: string | null =
    cursor && filtered.length > lines
      ? (selected.at(-1)?.cursor ?? parsed.tailCursor ?? cursor)
      : (parsed.tailCursor ?? cursor ?? null);
  if (nextCursor === null && (sinceInstant !== null || grep) && !cursor) {
    const anchor = await capture({
      command: 'journalctl',
      args: [
        ...(namespace ? [`--namespace=${namespace}`] : []),
        '--unit',
        unit,
        '--no-pager',
        '--show-cursor',
        '--lines',
        '0',
      ],
      cwd: '/',
      pathPolicy: 'bounded-system',
      ...readOptions,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (anchor.exitCode === 0) {
      const anchorLine = anchor.stdout
        .split('\n')
        .findLast((line) => journalCursorOf(line) !== null);
      nextCursor = anchorLine === undefined ? null : journalCursorOf(anchorLine);
    }
  }
  return {
    status: 'ok',
    lines: selected.map((entry) => entry.line),
    entries: selected.map(({ ts, line }) => ({ ts, line })),
    cursor: nextCursor,
  };
}

export function createDefaultHostAppsDriver(
  input: { capture?: StageCapture } = {},
): HostAppsDriver {
  const capture = input.capture ?? runStageCommand;
  return {
    async observeTimer(timer, options = {}) {
      const result = await capture({
        command: 'systemctl',
        /* `utc`: supported from systemd 240+ (unlike `unix`, added in 252) and unambiguous across host zones. */
        args: [
          'show',
          timer,
          '--no-pager',
          '--timestamp=utc',
          ...TIMER_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd timer observation failed', { cause: result });
      return timerObservation(timer, parseProperties(result.stdout));
    },
    async observe(unit, options = {}) {
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          unit,
          '--no-pager',
          '--timestamp=utc',
          ...SYSTEMD_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd observation failed', { cause: result });
      return systemdObservation(unit, parseProperties(result.stdout));
    },
    async observeMany(units, options = {}) {
      const requested = [...new Set(units)].sort();
      if (requested.length === 0) return new Map();
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          ...requested,
          '--no-pager',
          '--timestamp=utc',
          ...SYSTEMD_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd batch observation failed', { cause: result });
      const observed = new Map<string, HostAppsSystemdObservation>();
      for (const fields of parsePropertyRecords(result.stdout)) {
        const unit = scalarProperty(fields, 'Id');
        if (!unit || !requested.includes(unit)) {
          throw new Error('systemd batch returned an undeclared unit');
        }
        observed.set(unit, systemdObservation(unit, fields));
      }
      if (observed.size !== requested.length) {
        throw new Error('systemd batch omitted a declared unit');
      }
      return observed;
    },
    async restart(unit, options = {}) {
      const result = await capture({
        command: 'systemctl',
        args: ['restart', unit],
        cwd: '/',
        pathPolicy: 'bounded-system',
        timeoutMs: options.timeoutMs ?? 300_000,
        signal: options.signal,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd restart failed', { cause: result });
    },
    async stop(unit, options = {}) {
      const result = await capture({
        command: 'systemctl',
        args: ['stop', '--', unit],
        cwd: '/',
        pathPolicy: 'bounded-system',
        timeoutMs: options.timeoutMs ?? 300_000,
        signal: options.signal,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd stop failed', { cause: result });
    },
    async journal(unit, lines, cursor, namespace, options = {}) {
      return readSystemdJournal(capture, unit, lines, cursor, namespace, options);
    },
    async proveBoot(input) {
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          input.unit,
          '--no-pager',
          '--property=FragmentPath',
          '--property=ExecStart',
          '--property=WorkingDirectory',
          '--property=EnvironmentFiles',
          '--property=MemoryMax',
          '--property=MemoryHigh',
          '--property=MemorySwapMax',
          '--property=CPUQuotaPerSecUSec',
          '--property=TasksMax',
          '--property=OOMPolicy',
          '--property=KillMode',
          '--property=Restart',
          '--property=RestartUSec',
          '--property=RestartSteps',
          '--property=RestartMaxDelayUSec',
          '--property=StartLimitIntervalUSec',
          '--property=StartLimitBurst',
          '--property=TimeoutStopUSec',
          '--property=LogNamespace',
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0) throw new Error('systemd boot proof failed');
      const fields = parseProperties(result.stdout);
      const fragment = scalarProperty(fields, 'FragmentPath');
      if (!fragment?.startsWith('/')) return false;
      // tolerates: a fragment that cannot be opened; the boot proof is then false, the refusing answer.
      const handle = await open(
        fragment,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch(() => null);
      if (!handle) return false;
      let digest: string;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 1_048_576) return false;
        digest = sha256Hex(await handle.readFile());
      } finally {
        await handle.close();
      }
      const cpuQuota = systemdDurationUsec(scalarProperty(fields, 'CPUQuotaPerSecUSec'));
      const restartUsec = systemdDurationUsec(scalarProperty(fields, 'RestartUSec'));
      const restartMaxDelayUsec = systemdDurationUsec(
        scalarProperty(fields, 'RestartMaxDelayUSec'),
      );
      const startLimitUsec = systemdDurationUsec(
        scalarProperty(fields, 'StartLimitIntervalUSec'),
      );
      const timeoutStopUsec = systemdDurationUsec(
        scalarProperty(fields, 'TimeoutStopUSec'),
      );
      let logLifecycleMatches = input.logLifecycle === undefined;
      if (input.logLifecycle) {
        const policyFile = path.join(
          '/etc/systemd',
          `journald@${input.logLifecycle.namespace}.conf.d`,
          'stitchdevkit.conf',
        );
        // tolerates: a policy file that cannot be opened; the log lifecycle stays unmatched, the refusing answer.
        const policyHandle = await open(
          policyFile,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ).catch(() => null);
        if (policyHandle) {
          try {
            const policyStat = await policyHandle.stat();
            const policyDigest = policyStat.isFile()
              ? sha256Hex(await policyHandle.readFile())
              : null;
            logLifecycleMatches =
              policyDigest === input.logLifecycle.policySha256 &&
              scalarProperty(fields, 'LogNamespace') === input.logLifecycle.namespace;
          } finally {
            await policyHandle.close();
          }
        }
      }
      const launcherMatches = await verifyBootLauncher(input);
      const execStart = scalarProperty(fields, 'ExecStart') ?? '';
      const program = primaryExecStartPath(execStart);
      return (
        digest === input.unitFragmentSha256 &&
        launcherMatches &&
        systemdEffectiveBindingMatches({
          execStart,
          launched: program === null ? null : await launchedFile(program),
          environmentFiles: fields.get('EnvironmentFiles') ?? [],
          executable: input.executable,
          environmentFile: input.environmentFile,
          projectEnvironmentFile: input.projectEnvironmentFile,
        }) &&
        scalarProperty(fields, 'WorkingDirectory') === input.cwd &&
        nullableInteger(scalarProperty(fields, 'MemoryMax')) === input.memoryLimitBytes &&
        cpuQuota !== null &&
        Math.abs(cpuQuota / 10_000 - input.cpuPercent) < 0.001 &&
        timeoutStopUsec === input.stopTimeoutMs * 1_000 &&
        logLifecycleMatches &&
        (!input.policy ||
          systemdManagedPolicyMatches({
            memoryLimitBytes: input.memoryLimitBytes,
            memoryHighBytes: nullableInteger(scalarProperty(fields, 'MemoryHigh')),
            memorySwapLimitBytes: nullableInteger(
              scalarProperty(fields, 'MemorySwapMax'),
            ),
            tasksMax: nullableInteger(scalarProperty(fields, 'TasksMax')),
            oomPolicy: scalarProperty(fields, 'OOMPolicy') ?? 'unknown',
            killMode: scalarProperty(fields, 'KillMode') ?? 'unknown',
            restart: scalarProperty(fields, 'Restart') ?? 'unknown',
            restartDelayMs: restartUsec === null ? null : restartUsec / 1_000,
            startLimitIntervalMs:
              startLimitUsec === null ? null : Math.round(startLimitUsec / 1_000),
            startLimitBurst: nullableInteger(scalarProperty(fields, 'StartLimitBurst')),
            restartSteps: nullableInteger(scalarProperty(fields, 'RestartSteps')),
            restartMaxDelayMs:
              restartMaxDelayUsec === null ? null : restartMaxDelayUsec / 1_000,
            policy: input.policy,
          }))
      );
    },
    async start(unit) {
      /* A unit that fell into its start limit is forgotten first, as every start here does. */
      const systemctl = async (args: readonly string[]) => {
        const result = await capture({
          command: 'systemctl',
          args: [...args],
          cwd: '/',
          pathPolicy: 'bounded-system',
          timeoutMs: 300_000,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
        if (result.exitCode !== 0)
          throw new Error('systemd start failed', { cause: result });
        return result.stdout;
      };
      await startSystemdUnit(unit, {
        query: systemctl,
        run: async (args) => {
          await systemctl(args);
        },
      });
    },
    async probe(url, timeoutMs, options = {}) {
      try {
        const deadline = AbortSignal.timeout(timeoutMs);
        const response = await fetch(url, {
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
        });
        return response.ok;
      } catch {
        options.signal?.throwIfAborted();
        return false;
      }
    },
  };
}
