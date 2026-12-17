import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { mkdirExactMode } from '../../../src/index.ts';
import type {
  ReleaseProcessContext,
  SystemdManagedBootBinding,
} from '../contract/adapters.ts';
import { DeclaredBootProbeSchema } from '../contract/boot-probe.ts';
import type { DeploymentReader } from '../contract/deployment-readers.ts';
import { ManagedLogLifecycleSchema } from '../contract/managed-log-lifecycle.ts';
import { NodeDirectoryCapabilitySchema } from '../contract/node-directories.ts';
import { NodeSocketCapabilitySchema } from '../contract/node-sockets.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { SuccessExitCodesSchema } from '../contract/success-exit-codes.ts';
import {
  SystemdHandshakeSchema,
  SystemdManagedPolicySchema,
} from '../contract/systemd-policy.ts';
import { WireServiceRequestSchema } from '../contract/wire-service-contract.ts';
import { runStageCommand, type StageCapture, type StageRun } from '../engine/command.ts';
import {
  adoptDeploymentAccess,
  assertDeploymentAccessToolsAvailable,
  type DeploymentAccessRecord,
  releaseUnitGroup,
  restoreDeploymentAccess,
} from '../engine/deployment-access.ts';
import type {
  ProcessEpochStartEvidence,
  ProcessStartTime,
} from '../process/process-binding.ts';
import { readEnvironmentFileAsSystemd } from './systemd-environment-file.ts';
import {
  captureJournalCursor,
  type JournalPageVisitor,
  scanJournalSince,
} from './systemd-host-journal.ts';
import { observeSystemdUnit } from './systemd-host-observe.ts';
import { hostCapture, hostRun, type SystemdHostRuntime } from './systemd-host-runtime.ts';
import {
  commitUnits,
  installUnit,
  restoreInstalledUnit,
} from './systemd-host-unit-install.ts';
import { createSystemdScheduleHost } from './systemd-schedule-host.ts';
import type { SystemdScheduleHost } from './systemd-schedules.ts';
import { startSystemdUnit } from './systemd-unit-start.ts';

export const SystemdManagedBootBindingSchema = z
  .strictObject({
    launcher: absolutePath('systemd launcher must be absolute')
      .refine(
        (value) => !['sh', 'bash', 'dash', 'zsh', 'fish'].includes(path.basename(value)),
        { error: 'systemd managed binding cannot use a shell launcher' },
      )
      .optional(),
    launcherArgs: z
      .array(z.string().refine((value) => !/[\0\r\n]/.test(value)))
      .max(256)
      .optional(),
    args: z.array(z.string().refine((value) => !/[\0\r\n]/.test(value))).default([]),
    user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
    /** OS group the managed unit runs under; defaults to `user` when omitted. */
    group: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/)
      .optional(),
    policy: SystemdManagedPolicySchema.optional(),
    handshake: SystemdHandshakeSchema.optional(),
    logLifecycle: ManagedLogLifecycleSchema.optional(),
    /*
     * Capabilities, never paths. The node decides what each name resolves to,
     * so a project cannot grant itself write access to somewhere it chose.
     */
    nodeSockets: z.array(NodeSocketCapabilitySchema).default([]),
    nodeDirectories: z.array(NodeDirectoryCapabilitySchema).default([]),
    wireServices: z.array(WireServiceRequestSchema).default([]),
    /** Explicit unit stop boundary; overrides the application shutdown default when set. */
    stopTimeoutMs: StopTimeoutMsSchema.optional(),
    /** Exit codes beside 0 the unit counts as a clean stop (`SuccessExitStatus`). */
    successExitCodes: SuccessExitCodesSchema.optional(),
    /* A role's path is addressed on the issued port when the unit is written (`addressBootProbe`). */
    probe: DeclaredBootProbeSchema,
  })
  .transform((value) => ({
    ...value,
    group: value.group ?? value.user,
  }));

export interface SystemdProcessBinding {
  unit: string;
  boot?: SystemdManagedBootBinding;
}

export interface SystemdUnitInstallCheckpoint {
  unit: string;
  previousContents: Uint8Array | null;
  wasEnabled: boolean;
  logNamespace?: string;
  previousLogPolicy?: Uint8Array | null;
  /** Set by a deferred install: whether `commitUnits` must enable this unit. */
  enable?: boolean;
}

export type SystemdUnitState =
  'inactive' | 'activating' | 'active' | 'failed' | 'unknown';

export interface SystemdUnitObservation {
  unit: string;
  state: SystemdUnitState;
  loadState: string;
  activeState: string;
  subState: string;
  /** Mapped POSIX `si_code` of the main process when systemd reports one (`CLD_EXITED`/`KILLED`/`DUMPED`). */
  exitCode?: 'exited' | 'killed' | 'dumped';
  /** Numeric `ExecMainStatus`, populated only when `exitCode` is reported. */
  exitStatus?: number;
  /** Trimmed `Result` property from systemd when non-empty (for example `exit-code` or `signal`). */
  result?: string;
  pid: number;
  restartCount: number;
  startedAt: number;
  startTime?: ProcessStartTime;
  epochStart?: ProcessEpochStartEvidence;
  /** Digest of the exact installed unit bytes, when safely observable. */
  definitionSha256?: string;
  /**
   * The argv of the installed unit's `ExecStart`, when this encoder wrote it: what systemd executed, for
   * a process that has since renamed itself and no longer shows it in `/proc/<pid>/cmdline`.
   */
  definitionArgv?: readonly string[];
  runtime: {
    environment: Readonly<Record<string, string>>;
    cwd: string;
    argv: readonly string[];
    /** Kernel executable; interpreted entries are proved separately through argv. */
    executable: string;
  } | null;
}

export interface SystemdSupervisorDriver {
  observe(unit: string): Promise<SystemdUnitObservation>;
  writeBinding(
    context: ReleaseProcessContext,
    processName: string,
    environment: Readonly<Record<string, string>>,
  ): Promise<void>;
  installUnit?(
    context: ReleaseProcessContext,
    unit: string,
    expectedSha256: string,
    /** `deferred`: write the unit only; `commitUnits` reloads and enables them all. */
    options?: { commit: 'now' | 'deferred' },
  ): Promise<SystemdUnitInstallCheckpoint>;
  /** One `daemon-reload` for every deferred install, then the enables they need. */
  commitUnits?(checkpoints: readonly SystemdUnitInstallCheckpoint[]): Promise<void>;
  restoreUnit?(checkpoint: SystemdUnitInstallCheckpoint): Promise<void>;
  restart(unit: string): Promise<void>;
  start?(unit: string): Promise<void>;
  /**
   * The environment systemd builds from `file` as a unit's `EnvironmentFile=`, asked of systemd
   * itself (`readEnvironmentFileAsSystemd`). The host driver has it; a driver of a test, which
   * starts nothing, may not.
   */
  readEnvironmentFile?(file: string): Promise<Record<string, string>>;
  /** The one group the given units run as, from the unit files of their releases (`releaseUnitGroup`). */
  deploymentGroup?(
    units: readonly { unit: string; releaseRoot: string }[],
  ): Promise<number>;
  /** Verifies that host ACL tools required by `adoptDeploymentAccess` are available before activation. */
  preflightDeploymentAccess?(): Promise<void> | void;
  /**
   * Gives the deployment's barrier to `gid` and its readers; returns what it was
   * (`adoptDeploymentAccess`).
   */
  adoptDeploymentAccess?(
    runtimeRoot: string,
    gid: number,
    readers: readonly DeploymentReader[],
    options?: { stateReaders?: readonly DeploymentReader[] },
  ): Promise<DeploymentAccessRecord[]>;
  restoreDeploymentAccess?(previous: readonly DeploymentAccessRecord[]): Promise<void>;
  /** What the scheduled roles need of the host (`adapters/systemd-schedules.ts`). */
  schedules?: SystemdScheduleHost;
  stop(unit: string): Promise<void>;
  captureJournalCursor?(unit: string, namespace: string): Promise<string>;
  /** The unit's journal after `cursor`, page by page, until `visit` answers `true` (`systemd-host-journal.ts`). */
  scanJournalSince?(
    unit: string,
    namespace: string,
    cursor: string,
    visit: JournalPageVisitor,
  ): Promise<void>;
}

export function systemdBindingEnvironmentFile(
  stateRoot: string,
  processName: string,
): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('systemd state root must be absolute');
  if (!processName) throw new Error('systemd process name cannot be empty');
  return path.join(
    stateRoot,
    'runtime',
    'systemd',
    `${encodeURIComponent(processName)}.environment`,
  );
}

/**
 * The mode of `state/runtime/systemd`, which holds each process's binding environment.
 *
 * Only root reads it: the engine writes the files and systemd reads them as `EnvironmentFile=`
 * before it drops to the unit's account, so the unit's account never needs to enter it. It was
 * made by a plain `mkdir` and so had the mode of whatever umask the release ran under: `0o755`
 * under `022`, which let every account on the host list the bindings. `0o750` is the mode of
 * every other engine directory in the state root; the group is root's, and others get nothing.
 * The mode is set on an existing directory too, because one made by an earlier release under
 * `022` is the same directory and was never meant to be listed.
 */
export const SYSTEMD_BINDING_DIRECTORY_MODE = 0o750;

function quoteEnvironmentValue(value: string): string {
  if (value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new Error('systemd environment values cannot contain line breaks or NUL bytes');
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function createSystemdHostDriver(config?: {
  systemdRoot?: string;
  run?: StageRun;
  capture?: StageCapture;
}): SystemdSupervisorDriver {
  const runtime: SystemdHostRuntime = {
    systemdRoot: config?.systemdRoot ?? '/etc/systemd',
    run: config?.run ?? runStageCommand,
    capture: config?.capture ?? runStageCommand,
  };
  return {
    observe: (unit) => observeSystemdUnit(runtime, unit),
    async writeBinding(context, processName, environment) {
      const destination = systemdBindingEnvironmentFile(context.stateRoot, processName);
      const directory = path.dirname(destination);
      await mkdirExactMode(directory, {
        mode: SYSTEMD_BINDING_DIRECTORY_MODE,
        recursive: true,
      });
      await chmod(directory, SYSTEMD_BINDING_DIRECTORY_MODE);
      const contents = `${Object.entries(environment)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => `${name}=${quoteEnvironmentValue(value)}`)
        .join('\n')}\n`;
      await writeFileAtomic(destination, contents, { mode: 0o600 });
    },
    installUnit: (context, unit, expectedSha256, options) =>
      installUnit(runtime, context, unit, expectedSha256, options),
    commitUnits: (checkpoints) => commitUnits(runtime, checkpoints),
    restoreUnit: (checkpoint) => restoreInstalledUnit(runtime, checkpoint),
    async restart(unit) {
      await runtime.run(hostRun('systemctl', ['restart', unit]));
    },
    readEnvironmentFile: (file) => readEnvironmentFileAsSystemd(runtime.capture, file),
    async start(unit) {
      await startSystemdUnit(unit, {
        async query(args) {
          const result = await runtime.capture(hostCapture('systemctl', [...args]));
          if (result.exitCode !== 0)
            throw new Error(`systemctl ${args.join(' ')} exited ${result.exitCode}`);
          return result.stdout;
        },
        run: (args) => runtime.run(hostRun('systemctl', [...args])),
      });
    },
    async stop(unit) {
      await runtime.run(hostRun('systemctl', ['stop', unit]));
    },
    deploymentGroup: (units) => releaseUnitGroup({ units }),
    schedules: createSystemdScheduleHost(runtime),
    preflightDeploymentAccess: () => assertDeploymentAccessToolsAvailable(),
    adoptDeploymentAccess,
    restoreDeploymentAccess,
    captureJournalCursor: (unit, namespace) =>
      captureJournalCursor(runtime, unit, namespace),
    scanJournalSince: (unit, namespace, cursor, visit) =>
      scanJournalSince(runtime, unit, namespace, cursor, visit),
  };
}
