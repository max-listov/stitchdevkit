import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import { executableOnDisk } from '../node/update/process-table.ts';
import type {
  ProcessEpochStartEvidence,
  ProcessStartTime,
} from '../process/process-binding.ts';
import { startedAtFromTimestamp } from '../runtime/driver/start-time.ts';
import { readLinuxBootId } from '../system/boot-identity.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import type { SystemdUnitObservation, SystemdUnitState } from './systemd-host-driver.ts';
import { hostCapture, type SystemdHostRuntime } from './systemd-host-runtime.ts';
import { readUnitFile } from './systemd-host-unit-files.ts';

const SHOW_PROPERTIES = [
  'Id',
  'LoadState',
  'ActiveState',
  'SubState',
  'MainPID',
  'NRestarts',
  'ExecMainStartTimestampMonotonic',
  'ExecMainStartTimestamp',
];

function parseNonnegativeInteger(value: string | undefined): number {
  const parsed = Number(value ?? '0');
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

async function systemdProcessStartTime(value: number): Promise<ProcessStartTime> {
  if (value === 0) return { status: 'unknown', reason: 'not-reported' };
  // tolerates: a boot identity that cannot be read; the start time is then reported unknown ("boot-identity-unavailable"), never known.
  const bootId = await readLinuxBootId().catch(() => null);
  const parsedBootId = z.uuid().safeParse(bootId?.trim());
  return parsedBootId.success
    ? {
        status: 'known',
        value,
        domain: 'monotonic',
        unit: 'microseconds',
        bootId: parsedBootId.data,
      }
    : {
        status: 'unknown',
        reason: 'boot-identity-unavailable',
        rawValue: value,
      };
}

function classifyState(activeState: string, subState: string): SystemdUnitState {
  if (activeState === 'active' && subState === 'running') return 'active';
  if (activeState === 'activating') return 'activating';
  if (activeState === 'inactive' || activeState === 'deactivating') return 'inactive';
  if (activeState === 'failed') return 'failed';
  return 'unknown';
}

function parseProcessEnvironment(bytes: Uint8Array): Record<string, string> {
  return Object.fromEntries(
    new TextDecoder()
      .decode(bytes)
      .split('\0')
      .flatMap((entry) => {
        const separator = entry.indexOf('=');
        return separator < 1
          ? []
          : [[entry.slice(0, separator), entry.slice(separator + 1)]];
      }),
  );
}

function parseProcessArguments(bytes: Uint8Array): string[] {
  return new TextDecoder().decode(bytes).split('\0').filter(Boolean);
}

/** The main process's environment, cwd, argv and executable, or `null` when `/proc` no longer answers. */
async function observeRuntime(pid: number): Promise<SystemdUnitObservation['runtime']> {
  try {
    const [environment, cwd, argv, executable] = await Promise.all([
      readFile(`/proc/${pid}/environ`).then(parseProcessEnvironment),
      realpath(`/proc/${pid}/cwd`),
      readFile(`/proc/${pid}/cmdline`).then(parseProcessArguments),
      realpath(`/proc/${pid}/exe`).then(executableOnDisk),
    ]);
    return { environment, cwd, argv, executable };
  } catch {
    // tolerates: a main process whose /proc entries cannot be read (gone, or not ours); it is reported with no runtime observation (null).
    return null;
  }
}

/** Native process identity and installed unit, with a confirming read for the wall clock. */
export async function observeSystemdUnit(
  runtime: SystemdHostRuntime,
  unit: string,
): Promise<SystemdUnitObservation> {
  const result = await runtime.capture({
    ...hostCapture('systemctl', [
      'show',
      unit,
      '--no-pager',
      ...SHOW_PROPERTIES.map((name) => `--property=${name}`),
    ]),
    env: { PATH: Bun.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
  });
  if (result.exitCode !== 0)
    throw new Error('systemd process observation failed', { cause: result });
  const properties = parseProperties(result.stdout);
  const field = (name: string) => scalarProperty(properties, name);
  const pid = parseNonnegativeInteger(field('MainPID'));
  const observedRuntime = pid > 0 ? await observeRuntime(pid) : null;
  const activeState = field('ActiveState') ?? 'unknown';
  const subState = field('SubState') ?? 'unknown';
  const unitContents = await readUnitFile(path.join(runtime.systemdRoot, 'system', unit));
  const startedAt = parseNonnegativeInteger(field('ExecMainStartTimestampMonotonic'));
  const startTime = await systemdProcessStartTime(startedAt);
  let epochStart: ProcessEpochStartEvidence = {
    status: 'unavailable',
    reason: 'systemd-start-timestamp-unavailable',
  };
  const epoch = startedAtFromTimestamp(field('ExecMainStartTimestamp'));
  if (
    pid > 0 &&
    activeState === 'active' &&
    subState === 'running' &&
    startTime.status === 'known' &&
    epoch !== null
  ) {
    try {
      const confirmed = await runtime.capture({
        ...hostCapture('systemctl', [
          'show',
          unit,
          '--no-pager',
          '--property=MainPID',
          '--property=ActiveState',
          '--property=SubState',
          '--property=ExecMainStartTimestampMonotonic',
          '--property=ExecMainStartTimestamp',
        ]),
        env: { PATH: Bun.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
      });
      const next = parseProperties(confirmed.stdout);
      const stable =
        confirmed.exitCode === 0 &&
        [
          'MainPID',
          'ActiveState',
          'SubState',
          'ExecMainStartTimestampMonotonic',
          'ExecMainStartTimestamp',
        ].every((name) => scalarProperty(next, name) === field(name));
      epochStart = stable
        ? {
            status: 'known',
            milliseconds: Date.parse(epoch),
            source: 'systemd-exec-main-start-timestamp',
          }
        : {
            status: 'unavailable',
            reason:
              confirmed.exitCode === 0
                ? 'systemd-process-changed'
                : `systemd-confirmation-unavailable: ${describeFailure(confirmed)}`,
          };
    } catch (cause) {
      epochStart = {
        status: 'unavailable',
        reason: `systemd-confirmation-unavailable: ${describeFailure(cause)}`,
      };
    }
  }
  return {
    unit,
    state: classifyState(activeState, subState),
    loadState: field('LoadState') ?? 'unknown',
    activeState,
    subState,
    pid,
    restartCount: parseNonnegativeInteger(field('NRestarts')),
    startedAt,
    startTime,
    epochStart,
    ...(unitContents ? { definitionSha256: sha256Hex(unitContents) } : {}),
    runtime: observedRuntime,
  };
}
