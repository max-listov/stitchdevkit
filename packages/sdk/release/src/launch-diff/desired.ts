import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { roleAddressNames } from '../app/role-addresses.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import { effectiveSystemdRestartBackoff } from '../contract/systemd-policy.ts';
import { resolveProjectDeploymentStart } from '../deployment/profile.ts';
import {
  DEFAULT_SYSTEMD_STOP_TIMEOUT_MS,
  managedApplicationSystemdStopTimeoutMs,
  managedLogNamespace,
} from '../supervisor/systemd-boot-binding.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../traffic-switch/node-layout.ts';
import {
  type LaunchDefinition,
  LaunchDefinitionSchema,
  type LaunchLogs,
} from './contract.ts';
import {
  normalizeLogPath,
  normalizeReleaseRelativePath,
  sortEnvironmentRecord,
} from './normalize-paths.ts';

/** Default restart policy rendered by `systemd-boot-binding.ts` when `boot.policy` is omitted. */
const UNPOLICED_SYSTEMD_RESTART: {
  readonly condition: 'always';
  readonly delayMs: 2_000;
} = {
  condition: 'always',
  delayMs: 2_000,
};

export interface ExtractDesiredLaunchOptions {
  /** Override for the node-resolved launcher when the declaration omits an explicit launcher. */
  readonly nodeRuntimeLauncher?: string | undefined;
  /** Override for the bound project environment file path (never read). */
  readonly environmentFile?: string | undefined;
}

export interface DesiredLaunchExtraction {
  readonly definitions: readonly LaunchDefinition[];
  /**
   * Environment names whose values are owned by the execution node (ports, state root, wire
   * service sockets) rather than fixed in the repository declaration, keyed by `processName`.
   */
  readonly nodeManagedEnvNames: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Processes whose systemd boot binding omits an explicit launcher and therefore runs under
   * the node's managed Bun runtime (`<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`).
   */
  readonly nodeManagedLauncherProcesses: ReadonlySet<string>;
}

function projectEnvironmentFile(
  project: RepositoryReleaseProject | ReleaseProject,
  override: string | undefined,
): string | null {
  if (override !== undefined) return override;
  if ('environmentFile' in project && typeof project.environmentFile === 'string') {
    return project.environmentFile;
  }
  return null;
}

function resolveStopTimeoutMs(
  project: RepositoryReleaseProject | ReleaseProject,
  processName: string,
  bootStopTimeoutMs: number | undefined,
  processStopTimeoutMs: number | undefined,
  hasSystemdBinding: boolean,
): number | null {
  if (bootStopTimeoutMs !== undefined) return bootStopTimeoutMs;
  if (processStopTimeoutMs !== undefined) return processStopTimeoutMs;
  const managed = project.managedApplicationRuntime;
  if (
    managed &&
    (managed.processName === processName ||
      managed.roles.some((role) => role.processName === processName))
  ) {
    return managedApplicationSystemdStopTimeoutMs(managed.shutdown);
  }
  return hasSystemdBinding ? DEFAULT_SYSTEMD_STOP_TIMEOUT_MS : null;
}

/**
 * Derive normalized desired `LaunchDefinition` records from any DevKit release project
 * (`defineApp`, `defineManagedApplicationRelease`, or `defineReleaseProject`).
 *
 * Uses the same launcher, timeout, memory, restart, and log derivation rules as
 * `createRevisionBoundSystemdUnit` so pre-release comparison matches what activation writes.
 */
export function extractDesiredLaunchDefinitions(
  project: RepositoryReleaseProject | ReleaseProject,
  options: ExtractDesiredLaunchOptions = {},
): DesiredLaunchExtraction {
  const systemdBindings =
    project.processSupervisor.runtimeBindings?.kind === 'systemd'
      ? project.processSupervisor.runtimeBindings.processes
      : undefined;
  const envFile = projectEnvironmentFile(project, options.environmentFile);
  const definitions: LaunchDefinition[] = [];
  const nodeManagedEnvNames = new Map<string, ReadonlySet<string>>();
  const nodeManagedLauncherProcesses = new Set<string>();
  const addressNames = roleAddressNames(
    (project.runtimeManifest?.targets ?? []).map(({ id }) => id),
  );

  const processes = [...project.processes].sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const releaseProcess of processes) {
    const binding = systemdBindings?.[releaseProcess.name];
    const unit = binding?.unit ?? null;
    const boot = binding?.boot;
    const target = project.runtimeManifest?.targets.find(
      (candidate) =>
        candidate.kind === 'systemd' &&
        ((unit !== null && candidate.unit === unit) ||
          candidate.operator?.process === releaseProcess.name),
    );

    const normalizedEntrypoint = normalizeReleaseRelativePath(releaseProcess.executable);
    const start = resolveProjectDeploymentStart({
      project,
      entrypoint: normalizedEntrypoint,
      ...(releaseProcess.args ? { args: releaseProcess.args } : {}),
    });

    const resolvedLauncher =
      boot?.launcher ??
      options.nodeRuntimeLauncher ??
      project.nodeRuntimeLauncher?.executable ??
      releaseProcess.interpreter;

    let executable: string;
    let args: string[];
    if (start.declaredCommand) {
      executable = start.executable;
      args = [...start.args];
    } else if (resolvedLauncher !== undefined) {
      executable = resolvedLauncher;
      args = [
        ...(boot?.launcherArgs ?? []),
        start.executable,
        ...(boot?.args ?? []),
        ...start.args,
      ];
    } else if (boot !== undefined) {
      executable = 'bun';
      args = [
        ...(boot.launcherArgs ?? []),
        start.executable,
        ...(boot.args ?? []),
        ...start.args,
      ];
      nodeManagedLauncherProcesses.add(releaseProcess.name);
    } else {
      executable = start.executable;
      args = [...start.args];
    }

    const cwd = normalizeReleaseRelativePath(releaseProcess.cwd);
    const stopTimeoutMs = resolveStopTimeoutMs(
      project,
      releaseProcess.name,
      boot?.stopTimeoutMs,
      releaseProcess.stopTimeoutMs,
      binding !== undefined,
    );
    const maxMemoryBytes =
      target?.kind === 'systemd' ? target.resourceBudget.memoryMb * 1_048_576 : null;

    const restartPolicy = (() => {
      if (!boot) {
        return {
          restart: null,
          restartDelayMs: null,
          restartSteps: null,
          restartMaxDelayMs: null,
          startLimitIntervalMs: null,
          startLimitBurst: null,
        };
      }
      const policy = boot.policy;
      const restartDecl = policy?.restart ?? UNPOLICED_SYSTEMD_RESTART;
      const backoff = effectiveSystemdRestartBackoff(restartDecl);
      return {
        restart: restartDecl.condition,
        restartDelayMs: restartDecl.delayMs,
        restartSteps: backoff.steps,
        restartMaxDelayMs: backoff.maxDelayMs,
        startLimitIntervalMs: policy ? policy.startLimit.intervalMs : null,
        startLimitBurst: policy ? policy.startLimit.burst : null,
      };
    })();

    const logs: LaunchLogs = (() => {
      if (boot?.logLifecycle && unit !== null) {
        return {
          mode: 'journal',
          out: null,
          error: null,
          combined: null,
          namespace: managedLogNamespace(unit),
        };
      }
      if (boot) {
        const combined = normalizeLogPath(releaseProcess.logs.combined);
        return {
          mode: 'file',
          out: combined,
          error: combined,
          combined,
          namespace: null,
        };
      }
      const out = normalizeLogPath(releaseProcess.logs.out);
      const error = normalizeLogPath(releaseProcess.logs.error);
      const combined = normalizeLogPath(releaseProcess.logs.combined);
      return {
        mode: 'file',
        out,
        error,
        combined,
        namespace: null,
      };
    })();

    /* A path relative to the state root is completed by the node, so the declaration has no value to compare. */
    const statePaths = Object.entries(releaseProcess.statePathsEnv);
    const staticEnvironment = sortEnvironmentRecord({
      ...Object.fromEntries(statePaths.filter(([, value]) => isAbsolutePath(value))),
      ...(releaseProcess.environment ?? {}),
    });

    const wireEnvNames = [
      ...(releaseProcess.wireServices ?? []),
      ...(boot?.wireServices ?? []),
    ].flatMap((service) =>
      'socketEnvironment' in service ? [service.socketEnvironment] : [],
    );
    const managedEnv = new Set<string>([
      ...releaseProcess.portEnv,
      ...releaseProcess.stateRootEnv,
      ...statePaths.filter(([, value]) => !isAbsolutePath(value)).map(([name]) => name),
      ...wireEnvNames,
      TRAFFIC_SWITCH_ADDRESS_ENV,
      ...addressNames.filter((name) => !Object.hasOwn(staticEnvironment, name)),
    ]);
    nodeManagedEnvNames.set(releaseProcess.name, managedEnv);

    definitions.push(
      LaunchDefinitionSchema.parse({
        processName: releaseProcess.name,
        unit,
        source: 'declaration',
        executable,
        args,
        cwd,
        stopTimeoutMs,
        maxMemoryBytes,
        restartPolicy,
        logs,
        staticEnvironment,
        environmentFile: envFile,
      }),
    );
  }

  return { definitions, nodeManagedEnvNames, nodeManagedLauncherProcesses };
}
