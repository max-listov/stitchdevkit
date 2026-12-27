import { readlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../../src/exact-mode-file.ts';
import { ignoreMissing, lstatOrNull } from '../../../../src/fs-presence.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../../src/node-target-root.ts';
import { CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT } from '../../consumer-update/authority-policy.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../engine/command.ts';
import { NODE_OBSERVATION_SOCKET_ENV } from '../../node/observation/policy.ts';
import type { residentInstallTransaction } from '../../node/resident/install-transaction.ts';
import { NODE_READ_SOCKET_GROUP } from '../../node/resident/peer-credentials.ts';
import { RESIDENT_RUNTIME_ENVIRONMENT } from '../../node/resident/resident-runtime-environment.ts';
import { RESIDENT_STOP_TIMEOUT_MS } from '../../node/resident/stop-bound.ts';
import {
  type NodeUpdateScheduler,
  NodeUpdateSchedulerSchema,
} from '../../node/update/scheduler-contract.ts';
import { NODE_UPDATE_INTERVAL_SECONDS } from '../../node/update/scheduler-policy.ts';
import { parseSystemdNextElapse } from '../../node/update/scheduler-schedule.ts';
import { renderNodeSurfaceUpdateUnits } from '../../node/update/surface-update-unit.ts';
import {
  RESIDENT_READ_SOCKET_ENV,
  RUNTIME_OWNER_SOCKET_ENV,
} from '../../runtime/owner/owner-policy.ts';
import { refuseHostUnitHidingItsPaths } from '../../supervisor/unit-hidden-paths.ts';
import type { HostAppsProfile } from '../profile.ts';
import type {
  HostAppsInstallInput,
  HostAppsPaths,
  PreparedPlatformServices,
  ResidentReadActivation,
} from './contract.ts';
import { atomicSymlink } from './installed-files.ts';
import { installScratchRetention } from './scratch-retention.ts';

const SYSTEMD_ROOT = 'etc/systemd/system';
export const READ_SERVICE = 'stitchdevkit-node-read.service';
const RECONCILE_SERVICE = 'stitchdevkit-apps-reconcile.service';
export const UPDATE_TIMER = 'stitchdevkit-apps-update.timer';

/** How many times a started systemd unit is polled before activation refuses. */
const RESIDENT_POLL_ATTEMPTS = 100;
const RESIDENT_POLL_INTERVAL_MS = 50;
const TIMER_POLL_ATTEMPTS = 20;
const TIMER_POLL_INTERVAL_MS = 50;

/**
 * The unit that reconciles the host's applications at boot.
 *
 * `ReadWritePaths` is exactly what this reconcile writes, which is more than its state root:
 * the reconcile it runs also owns systemd drop-ins for boot-owned targets, so a sandbox that
 * allowed only the state root failed at every boot with `EROFS` on
 * `/etc/systemd/system/<unit>.d`. A hardened unit that cannot do its own job is not hardening.
 */
export function renderBootUnit(): string {
  return [
    '[Unit]',
    'Description=Reconcile StitchDevKit host applications',
    'After=local-fs.target network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    'ExecStart=/usr/local/bin/apps reconcile --json',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    'ProtectSystem=strict',
    'ReadWritePaths=/var/lib/stitchdevkit /etc/systemd/system',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/**
 * The unit of the resident bounded read service.
 *
 * `PrivateTmp=false` is deliberate: native owner proofs and declared worktrees observe the
 * host's /tmp and /var/tmp, and temporary writes stay confined to the engine's own state
 * (`ReadWritePaths`) instead of those host paths. A host-shaped target root also names the
 * sockets and the root itself in the environment, because the service cannot derive them.
 */
export function renderReadServiceUnit(input: {
  executable: string;
  paths: HostAppsPaths;
  targetRoot: string;
}): string {
  const { paths, targetRoot } = input;
  return [
    '[Unit]',
    'Description=StitchDevKit bounded resident node reads',
    'After=local-fs.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${input.executable}`,
    ...[
      ...Object.entries(RESIDENT_RUNTIME_ENVIRONMENT).map(([name, value]) => ({
        name,
        value,
      })),
      {
        name: CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT,
        value: paths.consumerUpdateAuthoritySocket,
      },
      ...(targetRoot === '/'
        ? []
        : [
            { name: NODE_ROOT_ENVIRONMENT, value: targetRoot },
            { name: RESIDENT_READ_SOCKET_ENV, value: paths.residentReadSocket },
            { name: NODE_OBSERVATION_SOCKET_ENV, value: paths.nodeObservationSocket },
            { name: RUNTIME_OWNER_SOCKET_ENV, value: paths.runtimeOwnerSocket },
          ]),
    ].map(
      ({ name, value }) =>
        `Environment=${JSON.stringify(`${name}=${value}`).replaceAll('%', '%%')}`,
    ),
    'Restart=always',
    'RestartSec=1s',
    `TimeoutStopSec=${RESIDENT_STOP_TIMEOUT_MS / 1_000}s`,
    'RuntimeDirectory=stitchdevkit',
    'RuntimeDirectoryMode=0750',
    'NoNewPrivileges=true',
    'PrivateTmp=false',
    'ProtectSystem=strict',
    'ProtectHome=read-only',
    'ReadWritePaths=/var/lib/stitchdevkit',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** Links `unit` into a target's `wants` directory so systemd starts it with that target. */
async function enableUnit(
  targetRoot: string,
  wantsDirectory: string,
  unit: string,
): Promise<void> {
  const wants = path.join(targetRoot, SYSTEMD_ROOT, wantsDirectory);
  await mkdirExactMode(wants, { mode: 0o755, recursive: true });
  await atomicSymlink(`../${unit}`, path.join(wants, unit));
}

/**
 * The boot unit exists only for a systemd node; any other Linux node loses the unit
 * and its `wants` link, so the reconcile it ran stops running at boot.
 */
async function installBootUnit(input: {
  paths: HostAppsPaths;
  profile: HostAppsProfile;
  targetRoot: string;
}): Promise<string | null> {
  const { paths, targetRoot } = input;
  if (input.profile.mode !== 'systemd') {
    if (paths.bootUnit) await unlink(paths.bootUnit).catch(ignoreMissing('boot unit'));
    await unlink(
      path.join(targetRoot, SYSTEMD_ROOT, 'multi-user.target.wants', RECONCILE_SERVICE),
    ).catch(ignoreMissing('boot unit link'));
    return null;
  }
  const bootUnit = paths.bootUnit;
  if (!bootUnit) throw new Error('Linux apps installation requires a systemd unit path');
  await mkdirExactMode(path.dirname(bootUnit), { mode: 0o755, recursive: true });
  await writeHostUnit(bootUnit, renderBootUnit());
  await enableUnit(targetRoot, 'multi-user.target.wants', RECONCILE_SERVICE);
  return bootUnit;
}

/** A node unit, refused before it is written when it names a path its own sandbox hides. */
async function writeHostUnit(file: string, contents: string): Promise<void> {
  refuseHostUnitHidingItsPaths(file, contents);
  await writeFileExactMode(file, contents, { mode: 0o644 });
}

/** The update service and its timer; returns the timer's path. */
async function installUpdateUnits(input: {
  paths: HostAppsPaths;
  targetRoot: string;
}): Promise<string> {
  const { paths, targetRoot } = input;
  const units = renderNodeSurfaceUpdateUnits({ binRoot: paths.binRoot });
  if (!paths.updateUnit || !paths.updateTimer) {
    throw new Error('Linux apps installation requires systemd update unit paths');
  }
  await mkdirExactMode(path.dirname(paths.updateUnit), { mode: 0o755, recursive: true });
  await writeHostUnit(paths.updateUnit, units.service);
  await writeHostUnit(paths.updateTimer, units.timer);
  await enableUnit(targetRoot, 'timers.target.wants', UPDATE_TIMER);
  return paths.updateTimer;
}

/** The properties `systemctl show` printed, by name. */
function parseShownProperties(stdout: string): Record<string, string> {
  const properties: Record<string, string> = {};
  for (const line of stdout.trim().split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) properties[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return properties;
}

const withoutDeletedSuffix = (executable: string | null): string | undefined =>
  executable?.replace(/ \(deleted\)$/u, '');

/**
 * Makes systemd serve the new generation, and proves it.
 *
 * Publishing `current` and a new unit is not an upgrade while systemd is still serving the old
 * inode, so the manager is reconciled and the running process must resolve to this
 * generation's physical binary. `systemctl restart` returns when the job starts, not after the
 * manager's executor has completed `execve`; the wait is therefore bounded and proves the
 * final process, never the transient executor PID. A mismatch names what was expected and what
 * was observed after the last poll.
 */
/**
 * Ensures the Linux system group `stitchdevkit-read` exists so `node-read.sock` can be owned by
 * `root:stitchdevkit-read` (`0660`) without widening permissions on mutating sockets.
 */
async function ensureNodeReadSocketGroup(
  systemd?: NonNullable<HostAppsInstallInput['systemd']>,
): Promise<void> {
  const capture = systemd?.capture ?? runStageCommand;
  const run = systemd?.run ?? runStageCommand;
  const check = await capture({
    command: 'getent',
    args: ['group', NODE_READ_SOCKET_GROUP],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (check.exitCode === 0) return;
  await run({
    command: 'groupadd',
    args: ['--system', NODE_READ_SOCKET_GROUP],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
}

export async function reconcileResidentSystemd(input: {
  systemd: NonNullable<HostAppsInstallInput['systemd']> | undefined;
  expectedExecutable: string;
  version: string;
}): Promise<ResidentReadActivation> {
  const systemd = input.systemd ?? {
    run: runStageCommand,
    capture: runStageCommand,
    readExecutable: (pid: number) => readlink(`/proc/${pid}/exe`),
  };
  const manager = (args: string[]) =>
    systemd.run({
      command: 'systemctl',
      args,
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  await manager(['daemon-reload']);
  await manager(['restart', READ_SERVICE]);
  const readExecutable =
    systemd.readExecutable ?? ((value: number) => readlink(`/proc/${value}/exe`));
  let runningExecutable: string | null = null;
  let pid: number | null = null;
  let activationFailure = 'resident-node-read-activation-failed';
  for (let attempt = 0; attempt < RESIDENT_POLL_ATTEMPTS; attempt += 1) {
    const observed = await systemd.capture({
      command: 'systemctl',
      args: [
        'show',
        READ_SERVICE,
        '--no-pager',
        '--property=ActiveState',
        '--property=MainPID',
      ],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    const properties = parseShownProperties(observed.stdout);
    const observedPid = Number(properties.MainPID);
    if (
      observed.exitCode === 0 &&
      properties.ActiveState === 'active' &&
      Number.isSafeInteger(observedPid) &&
      observedPid > 0
    ) {
      pid = observedPid;
      // tolerates: an executable that cannot be read; it counts as a mismatch and the failure detail below reports it as unavailable.
      runningExecutable = await readExecutable(observedPid).catch(() => null);
      if (withoutDeletedSuffix(runningExecutable) === input.expectedExecutable) break;
      activationFailure = `resident-node-read-executable-mismatch: expected ${input.expectedExecutable}, observed ${runningExecutable ?? 'unavailable'}`;
    }
    if (attempt < RESIDENT_POLL_ATTEMPTS - 1)
      await (systemd.sleep ?? Bun.sleep)(RESIDENT_POLL_INTERVAL_MS);
  }
  if (
    pid === null ||
    withoutDeletedSuffix(runningExecutable) !== input.expectedExecutable
  )
    throw new Error(activationFailure);
  return {
    status: 'reconciled',
    manager: 'systemd',
    executable: runningExecutable,
    generation: input.version,
    pid,
  };
}

/**
 * Starts the installed systemd update timer and proves systemd holds it active.
 *
 * `systemctl daemon-reload` alone picks up a newly written `.timer` and its `timers.target.wants`
 * link for future boots, not for the running host: without an explicit `start`, a freshly
 * bootstrapped Linux node stays `inactive (dead)` until its next reboot. Using `start` rather than
 * `restart` keeps an active timer and any in-flight automatic update running from its service
 * undisturbed while still activating a stopped or newly installed timer.
 */
export async function activateLinuxUpdateTimer(input: {
  systemd: NonNullable<HostAppsInstallInput['systemd']> | undefined;
  updateTimerPath: string;
  onStarted?: () => void;
}): Promise<NodeUpdateScheduler> {
  const systemd = input.systemd ?? {
    run: runStageCommand,
    capture: runStageCommand,
  };
  await systemd.run({
    command: 'systemctl',
    args: ['start', UPDATE_TIMER],
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  input.onStarted?.();
  let lastState = 'unavailable';
  for (let attempt = 0; attempt < TIMER_POLL_ATTEMPTS; attempt += 1) {
    const observed = await systemd.capture({
      command: 'systemctl',
      args: [
        'show',
        UPDATE_TIMER,
        '--no-pager',
        '--property=ActiveState',
        '--property=NextElapseUSecRealtime',
        '--timestamp=utc',
      ],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    const properties = parseShownProperties(observed.stdout);
    if (observed.exitCode === 0 && properties.ActiveState === 'active') {
      const nextRunAt = properties.NextElapseUSecRealtime
        ? parseSystemdNextElapse(properties.NextElapseUSecRealtime)
        : null;
      return NodeUpdateSchedulerSchema.parse({
        manager: 'systemd',
        unit: input.updateTimerPath,
        status: 'scheduled',
        intervalSeconds: NODE_UPDATE_INTERVAL_SECONDS,
        nextRunAt,
        detail: 'The systemd timer is enabled and active.',
      });
    }
    lastState =
      observed.exitCode === 0
        ? properties.ActiveState || 'unknown'
        : `exit-${observed.exitCode ?? 'signal'}`;
    if (attempt < TIMER_POLL_ATTEMPTS - 1)
      await (systemd.sleep ?? Bun.sleep)(TIMER_POLL_INTERVAL_MS);
  }
  throw new Error(
    `node-update-timer-activation-failed: expected active, observed ${lastState}`,
  );
}

/**
 * The Linux node's units: the boot reconcile, the update timer, and the resident read service.
 *
 * A host-shaped target root stops at projecting the units and never touches the machine
 * running the test or the build; only the host root, or a root a test asked to activate,
 * reconciles systemd. The returned activation starts after node documents are published and
 * before old generations are reclaimed, so a failing install never spends the node's rollback.
 */
export async function prepareLinuxServices(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  profile: HostAppsProfile;
  targetRoot: string;
  versionRoot: string;
  version: string;
  multicallBinary: string;
  transaction?: ReturnType<typeof residentInstallTransaction>;
}): Promise<PreparedPlatformServices> {
  const { installer, paths, targetRoot, versionRoot, version } = input;
  const hadUpdateTimer =
    paths.updateTimer !== null && (await lstatOrNull(paths.updateTimer)) !== null;
  const bootUnit = await installBootUnit(input);
  const updateTimer = await installUpdateUnits({ paths, targetRoot });
  await installScratchRetention({ targetRoot });
  if (!paths.readServiceUnit) {
    throw new Error('Linux apps installation requires resident read service unit path');
  }
  const executable = path.join(versionRoot, 'node-read-service');
  await writeHostUnit(
    paths.readServiceUnit,
    renderReadServiceUnit({ executable, paths, targetRoot }),
  );
  await enableUnit(targetRoot, 'multi-user.target.wants', READ_SERVICE);
  const projected: ResidentReadActivation = {
    status: 'projected',
    manager: 'systemd',
    executable,
    generation: version,
    pid: null,
  };
  const projectedScheduler = NodeUpdateSchedulerSchema.parse({
    manager: 'systemd',
    unit: updateTimer,
    status: 'projected',
    intervalSeconds: NODE_UPDATE_INTERVAL_SECONDS,
    nextRunAt: null,
    detail: 'Scheduler files are projected; native activation is not proved.',
  });
  const activates = targetRoot === '/' || installer.activateSystemd === true;
  const prepared = {
    bootUnit,
    updateTimer,
    readServiceUnit: paths.readServiceUnit,
  };
  return {
    ...prepared,
    activate: async () => {
      if (!activates) {
        return {
          ...prepared,
          updateScheduler: projectedScheduler,
          residentReadActivation: projected,
        };
      }
      await ensureNodeReadSocketGroup(installer.systemd);
      const residentReadActivation = await reconcileResidentSystemd({
        systemd: installer.systemd,
        expectedExecutable: path.join(versionRoot, input.multicallBinary),
        version,
      });
      const updateScheduler = await activateLinuxUpdateTimer({
        systemd: installer.systemd,
        updateTimerPath: updateTimer,
        ...(!hadUpdateTimer && input.transaction
          ? {
              onStarted: () => {
                const run = installer.systemd?.run ?? runStageCommand;
                input.transaction?.onRollback(async () => {
                  await run({
                    command: 'systemctl',
                    args: ['stop', UPDATE_TIMER],
                    cwd: '/',
                    pathPolicy: 'bounded-system',
                    descendants: 'terminate-after-leader',
                    output: 'operator',
                    timeoutMs: STAGE_COMMAND_CEILING_MS,
                  });
                });
              },
            }
          : {}),
      });
      return {
        ...prepared,
        updateScheduler,
        residentReadActivation,
      };
    },
  };
}
