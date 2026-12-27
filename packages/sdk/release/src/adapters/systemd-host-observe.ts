import { readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import { executableOnDisk } from '../node/update/process-table.ts';
import type {
  ProcessEpochStartEvidence,
  ProcessStartTime,
} from '../process/process-binding.ts';
import { startedAtFromTimestamp } from '../runtime/driver/start-time.ts';
import { decodeExecStart } from '../supervisor/systemd-unit-values.ts';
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
  'ExecMainCode',
  'ExecMainStatus',
  'Result',
  'ExecMainStartTimestampMonotonic',
  'ExecMainStartTimestamp',
];

function parseNonnegativeInteger(value: string | undefined): number {
  const parsed = Number(value ?? '0');
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parseExecMainCode(
  value: string | undefined,
): SystemdUnitObservation['exitCode'] {
  const trimmed = value?.trim();
  if (trimmed === '1') return 'exited';
  if (trimmed === '2') return 'killed';
  if (trimmed === '3') return 'dumped';
  return undefined;
}

function parseExactNonnegativeInteger(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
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

/**
 * The main process's environment, cwd, argv and executable, or `null` while they cannot be read as
 * one program's: `/proc` no longer answers, or the process is between systemd's fork and the
 * unit's program.
 *
 * systemd reports a `Type=simple` unit started, with its `MainPID`, as soon as it forked, and the
 * child runs systemd's executor first, whose `argv[0]` is the program's name in parentheses
 * (`(bun)`), before it executes the program. For its first moments the executor still has a name of its
 * own in `argv[0]`, so it is known by its file as well. Measured on systemd 259, reading `MainPID` right after
 * `systemd-run` 40 times: 22 reads found the executor (`exe` the executor, `argv[0]` `(bun)`), 8 an
 * `exec` under way (`exe` already the program, `cmdline` still empty), 10 the program. The reads
 * are separate files, so an image that changes between them pairs one program's executable with
 * another's arguments; a release once read `bun` with no script and refused its own process as
 * outside its binding. So the executable is read before and after the rest, and a read that saw the
 * image change, an empty `cmdline` or the executor's placeholder is no reading yet: the caller
 * reads again until its budget runs out.
 */
export async function observeMainProcessRuntime(
  pid: number,
): Promise<SystemdUnitObservation['runtime']> {
  try {
    const before = await realpath(`/proc/${pid}/exe`);
    const [environment, cwd, argv] = await Promise.all([
      readFile(`/proc/${pid}/environ`).then(parseProcessEnvironment),
      realpath(`/proc/${pid}/cwd`),
      readFile(`/proc/${pid}/cmdline`).then(parseProcessArguments),
    ]);
    const after = await realpath(`/proc/${pid}/exe`);
    const first = argv[0];
    if (
      before !== after ||
      first === undefined ||
      /^\(.*\)$/.test(first) ||
      path.basename(after) === 'systemd-executor'
    )
      return null;
    return { environment, cwd, argv, executable: executableOnDisk(after) };
  } catch {
    // tolerates: a main process whose /proc entries cannot be read (gone, or not ours); it is reported with no runtime observation (null).
    return null;
  }
}

/** Whether the process is there and the kernel refuses this one the name of its program. */
async function mainProcessReadIsDenied(pid: number): Promise<boolean> {
  try {
    await readlink(`/proc/${pid}/exe`);
    return false;
  } catch (error) {
    // tolerates: a process that is gone or between two programs; only a refusal is an answer here.
    const code = errnoCodeOf(error);
    return code === 'EACCES' || code === 'EPERM';
  }
}

function definitionArgvOf(unitContents: Uint8Array | null): {
  definitionArgv?: string[];
} {
  const argv = unitContents
    ? (decodeExecStart(new TextDecoder().decode(unitContents))?.argv ?? null)
    : null;
  return argv ? { definitionArgv: argv } : {};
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
  const observedRuntime = pid > 0 ? await observeMainProcessRuntime(pid) : null;
  const runtimeDenied =
    pid > 0 && observedRuntime === null && (await mainProcessReadIsDenied(pid));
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
  const exitCode = parseExecMainCode(field('ExecMainCode'));
  const exitStatus =
    exitCode !== undefined
      ? parseExactNonnegativeInteger(field('ExecMainStatus'))
      : undefined;
  const unitResult = field('Result')?.trim();
  return {
    unit,
    state: classifyState(activeState, subState),
    loadState: field('LoadState') ?? 'unknown',
    activeState,
    subState,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(exitStatus !== undefined ? { exitStatus } : {}),
    ...(unitResult ? { result: unitResult } : {}),
    pid,
    restartCount: parseNonnegativeInteger(field('NRestarts')),
    startedAt,
    startTime,
    epochStart,
    ...(unitContents ? { definitionSha256: sha256Hex(unitContents) } : {}),
    ...definitionArgvOf(unitContents),
    runtime: observedRuntime,
    ...(runtimeDenied ? { runtimeDenied } : {}),
  };
}
