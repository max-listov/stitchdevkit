import path from 'node:path';
import { parseNodeRuntimeId } from '../runtime/node-runtime-store.ts';
import {
  LAUNCH_DIFF_EXIT_CODES,
  type LaunchDefinition,
  type LaunchDiffOutcome,
  type LaunchDiffValue,
  type LaunchFieldDiff,
  type LaunchProcessDiff,
  type LaunchProcessOutcome,
  type LaunchSemanticMapping,
} from './contract.ts';

export interface DiffLaunchOptions {
  /**
   * Node-owned environment variable names per process (`portEnv`, `stateRootEnv`, wire-service
   * sockets) whose runtime values belong to the host rather than the repository declaration.
   */
  readonly nodeManagedEnvNames?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** Processes running under the node's managed Bun runtime (no explicit launcher declared). */
  readonly nodeManagedLauncherProcesses?: ReadonlySet<string> | undefined;
  /** Processes whose live definition could not be read from the node. */
  readonly unreadableProcesses?:
    | ReadonlyMap<string, { readonly unit: string | null; readonly reason: string }>
    | undefined;
}

export interface LaunchDiffEvaluation {
  readonly outcome: LaunchDiffOutcome;
  readonly exitCode:
    | typeof LAUNCH_DIFF_EXIT_CODES.unchanged
    | typeof LAUNCH_DIFF_EXIT_CODES.changed
    | typeof LAUNCH_DIFF_EXIT_CODES.unknown;
  readonly processes: LaunchProcessDiff[];
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => value === right[index])
  );
}

function pushDiff(
  diffs: LaunchFieldDiff[],
  field: string,
  live: LaunchDiffValue,
  desired: LaunchDiffValue,
  semanticMapping?: LaunchSemanticMapping,
): void {
  diffs.push({
    field,
    live,
    desired,
    ...(semanticMapping ? { semanticMapping } : {}),
  });
}

function compareLogs(
  diffs: LaunchFieldDiff[],
  live: LaunchDefinition,
  desired: LaunchDefinition,
  isLegacy: boolean,
): void {
  if (live.logs.mode !== desired.logs.mode) {
    pushDiff(
      diffs,
      'logs.mode',
      live.logs.mode,
      desired.logs.mode,
      isLegacy
        ? {
            legacyField: 'out_file/error_file',
            systemdField: 'StandardOutput/StandardError',
          }
        : undefined,
    );
  }
  if (live.logs.namespace !== desired.logs.namespace) {
    pushDiff(
      diffs,
      'logs.namespace',
      live.logs.namespace,
      desired.logs.namespace,
      isLegacy
        ? {
            legacyField: 'out_file/error_file',
            systemdField: 'LogNamespace',
          }
        : undefined,
    );
  }
  if (live.logs.mode === 'journal' && desired.logs.mode === 'journal') return;
  if (live.logs.out !== desired.logs.out) {
    pushDiff(
      diffs,
      'logs.out',
      live.logs.out,
      desired.logs.out,
      isLegacy ? { legacyField: 'out_file', systemdField: 'StandardOutput' } : undefined,
    );
  }
  if (live.logs.error !== desired.logs.error) {
    pushDiff(
      diffs,
      'logs.error',
      live.logs.error,
      desired.logs.error,
      isLegacy ? { legacyField: 'error_file', systemdField: 'StandardError' } : undefined,
    );
  }
  if (live.logs.combined !== desired.logs.combined) {
    pushDiff(
      diffs,
      'logs.combined',
      live.logs.combined,
      desired.logs.combined,
      isLegacy
        ? { legacyField: 'log_file', systemdField: 'StandardOutput/StandardError' }
        : undefined,
    );
  }
}

function compareEnvironment(
  diffs: LaunchFieldDiff[],
  live: LaunchDefinition,
  desired: LaunchDefinition,
  managedNames: ReadonlySet<string>,
  isLegacy: boolean,
): void {
  const keys = [
    ...new Set([
      ...Object.keys(live.staticEnvironment),
      ...Object.keys(desired.staticEnvironment),
    ]),
  ].sort();

  for (const key of keys) {
    const desiredHas = Object.hasOwn(desired.staticEnvironment, key);
    if (!desiredHas && managedNames.has(key)) continue;
    const liveValue = live.staticEnvironment[key] ?? null;
    const desiredValue = desired.staticEnvironment[key] ?? null;
    if (liveValue !== desiredValue) {
      pushDiff(
        diffs,
        `staticEnvironment.${key}`,
        liveValue,
        desiredValue,
        isLegacy
          ? { legacyField: `env.${key}`, systemdField: `Environment=${key}` }
          : undefined,
      );
    }
  }

  if (
    desired.environmentFile !== null &&
    (!isLegacy || live.environmentFile !== null) &&
    live.environmentFile !== desired.environmentFile
  ) {
    pushDiff(
      diffs,
      'environmentFile',
      live.environmentFile,
      desired.environmentFile,
      isLegacy ? { legacyField: 'env_file', systemdField: 'EnvironmentFile' } : undefined,
    );
  }
}

/** Whether `executable` is bare `bun` or a node-managed runtime binary (`.../runtimes/bun-<ver>-<12hex>/bun`). */
function isNodeManagedBunLauncher(executable: string): boolean {
  if (executable === 'bun') return true;
  if (!path.posix.isAbsolute(executable)) return false;
  const normalized = path.posix.normalize(executable);
  if (path.posix.basename(normalized) !== 'bun') return false;
  const runtimeDir = path.posix.dirname(normalized);
  const runtimesParent = path.posix.dirname(runtimeDir);
  return (
    path.posix.basename(runtimesParent) === 'runtimes' &&
    parseNodeRuntimeId(path.posix.basename(runtimeDir)) !== null
  );
}

function diffProcessDefinitions(
  live: LaunchDefinition,
  desired: LaunchDefinition,
  managedNames: ReadonlySet<string>,
  usesNodeManagedLauncher: boolean,
): LaunchFieldDiff[] {
  const diffs: LaunchFieldDiff[] = [];
  const isLegacy = live.source === 'legacy-dump' && desired.source !== 'legacy-dump';

  const executableMatches =
    live.executable === desired.executable ||
    (usesNodeManagedLauncher &&
      desired.executable === 'bun' &&
      isNodeManagedBunLauncher(live.executable));
  if (!executableMatches) {
    pushDiff(
      diffs,
      'executable',
      live.executable,
      desired.executable,
      isLegacy
        ? { legacyField: 'exec_interpreter/script', systemdField: 'ExecStart[0]' }
        : undefined,
    );
  }
  if (!sameStringArray(live.args, desired.args)) {
    pushDiff(
      diffs,
      'args',
      [...live.args],
      [...desired.args],
      isLegacy
        ? { legacyField: 'interpreter_args/script/args', systemdField: 'ExecStart[1..]' }
        : undefined,
    );
  }
  if (live.cwd !== desired.cwd) {
    pushDiff(
      diffs,
      'cwd',
      live.cwd,
      desired.cwd,
      isLegacy ? { legacyField: 'cwd', systemdField: 'WorkingDirectory' } : undefined,
    );
  }
  if (live.stopTimeoutMs !== desired.stopTimeoutMs) {
    pushDiff(
      diffs,
      'stopTimeoutMs',
      live.stopTimeoutMs,
      desired.stopTimeoutMs,
      isLegacy
        ? { legacyField: 'kill_timeout', systemdField: 'TimeoutStopSec' }
        : undefined,
    );
  }
  if (live.maxMemoryBytes !== desired.maxMemoryBytes) {
    pushDiff(
      diffs,
      'maxMemoryBytes',
      live.maxMemoryBytes,
      desired.maxMemoryBytes,
      isLegacy
        ? { legacyField: 'max_memory_restart', systemdField: 'MemoryMax' }
        : undefined,
    );
  }

  if (live.restartPolicy.restart !== desired.restartPolicy.restart) {
    pushDiff(
      diffs,
      'restartPolicy.restart',
      live.restartPolicy.restart,
      desired.restartPolicy.restart,
      isLegacy ? { legacyField: 'autorestart', systemdField: 'Restart' } : undefined,
    );
  }
  if (live.restartPolicy.restartDelayMs !== desired.restartPolicy.restartDelayMs) {
    pushDiff(
      diffs,
      'restartPolicy.restartDelayMs',
      live.restartPolicy.restartDelayMs,
      desired.restartPolicy.restartDelayMs,
      isLegacy
        ? {
            legacyField: 'restart_delay/exp_backoff_restart_delay',
            systemdField: 'RestartSec',
          }
        : undefined,
    );
  }
  if (
    (!isLegacy || live.restartPolicy.restartSteps !== null) &&
    live.restartPolicy.restartSteps !== desired.restartPolicy.restartSteps
  ) {
    pushDiff(
      diffs,
      'restartPolicy.restartSteps',
      live.restartPolicy.restartSteps,
      desired.restartPolicy.restartSteps,
    );
  }
  if (
    (!isLegacy || live.restartPolicy.restartMaxDelayMs !== null) &&
    live.restartPolicy.restartMaxDelayMs !== desired.restartPolicy.restartMaxDelayMs
  ) {
    pushDiff(
      diffs,
      'restartPolicy.restartMaxDelayMs',
      live.restartPolicy.restartMaxDelayMs,
      desired.restartPolicy.restartMaxDelayMs,
    );
  }
  if (
    live.restartPolicy.startLimitIntervalMs !== desired.restartPolicy.startLimitIntervalMs
  ) {
    pushDiff(
      diffs,
      'restartPolicy.startLimitIntervalMs',
      live.restartPolicy.startLimitIntervalMs,
      desired.restartPolicy.startLimitIntervalMs,
      isLegacy
        ? { legacyField: 'min_uptime', systemdField: 'StartLimitIntervalSec' }
        : undefined,
    );
  }
  if (live.restartPolicy.startLimitBurst !== desired.restartPolicy.startLimitBurst) {
    pushDiff(
      diffs,
      'restartPolicy.startLimitBurst',
      live.restartPolicy.startLimitBurst,
      desired.restartPolicy.startLimitBurst,
      isLegacy
        ? { legacyField: 'max_restarts', systemdField: 'StartLimitBurst' }
        : undefined,
    );
  }

  compareLogs(diffs, live, desired, isLegacy);
  compareEnvironment(diffs, live, desired, managedNames, isLegacy);

  return diffs;
}

/**
 * Compare live process launch definitions against the desired release declaration field by field.
 *
 * Returns a strict 3-way outcome (`unchanged` -> 0, `changed` -> 2, `unknown` -> 3). Any
 * unreadable process makes the overall outcome `unknown` so incomplete reads never masquerade
 * as `unchanged`.
 */
export function diffLaunchDefinitions(
  live: readonly LaunchDefinition[],
  desired: readonly LaunchDefinition[],
  options: DiffLaunchOptions = {},
): LaunchDiffEvaluation {
  const liveByName = new Map(live.map((entry) => [entry.processName, entry]));
  const desiredByName = new Map(desired.map((entry) => [entry.processName, entry]));
  const unreadable = options.unreadableProcesses ?? new Map();

  const processNames = [
    ...new Set([...liveByName.keys(), ...desiredByName.keys(), ...unreadable.keys()]),
  ].sort();

  const processes: LaunchProcessDiff[] = [];

  for (const processName of processNames) {
    const failed = unreadable.get(processName);
    if (failed) {
      processes.push({
        processName,
        unit: failed.unit,
        outcome: 'unknown',
        diffs: [],
        reason: failed.reason,
      });
      continue;
    }

    const liveDef = liveByName.get(processName);
    const desiredDef = desiredByName.get(processName);

    if (!liveDef && desiredDef) {
      processes.push({
        processName,
        unit: desiredDef.unit,
        outcome: 'added',
        diffs: [
          {
            field: 'process',
            live: null,
            desired: desiredDef.unit ?? desiredDef.processName,
          },
        ],
      });
      continue;
    }

    if (liveDef && !desiredDef) {
      processes.push({
        processName,
        unit: liveDef.unit,
        outcome: 'removed',
        diffs: [
          {
            field: 'process',
            live: liveDef.unit ?? liveDef.processName,
            desired: null,
          },
        ],
      });
      continue;
    }

    if (!liveDef || !desiredDef) continue;

    const managed = options.nodeManagedEnvNames?.get(processName) ?? new Set<string>();
    const usesNodeManagedLauncher =
      options.nodeManagedLauncherProcesses?.has(processName) ?? false;
    const diffs = diffProcessDefinitions(
      liveDef,
      desiredDef,
      managed,
      usesNodeManagedLauncher,
    );
    const outcome: LaunchProcessOutcome = diffs.length === 0 ? 'unchanged' : 'changed';
    processes.push({
      processName,
      unit: desiredDef.unit ?? liveDef.unit,
      outcome,
      diffs,
    });
  }

  const hasUnknown = processes.some((entry) => entry.outcome === 'unknown');
  const hasChanged = processes.some(
    (entry) =>
      entry.outcome === 'changed' ||
      entry.outcome === 'added' ||
      entry.outcome === 'removed',
  );

  const outcome: LaunchDiffOutcome = hasUnknown
    ? 'unknown'
    : hasChanged
      ? 'changed'
      : 'unchanged';

  return {
    outcome,
    exitCode: LAUNCH_DIFF_EXIT_CODES[outcome],
    processes,
  };
}
