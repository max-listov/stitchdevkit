import path from 'node:path';
import { runFiniteCommand } from '../../../src/command.ts';
import type { HostAppRow } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import {
  type HostAppsRestartObservation,
  observeHostAppsRestart,
} from '../host-apps/restart-observation.ts';
import { LAUNCHCTL } from '../supervisor/launchctl-stage.ts';
import {
  type LaunchctlRunner,
  loadAndStartLaunchdAgent,
  resolveLaunchdUserDomain,
  restartLaunchdAgent,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import { defaultDarwinLaunchdPaths } from '../supervisor/launchd-managed-plist.ts';
import {
  type AppsDeleteHostOptions,
  type AppsUnitControlResult,
  defaultSystemctlRunner,
  runDarwinUnitDelete,
  runLinuxUnitDelete,
  validateDarwinUnit,
  validateSystemdUnits,
} from './console-delete.ts';
import { type AppsConsoleModel, selectedAppsItem } from './console-model.ts';
import { isCompletedOneshot } from './console-telemetry.ts';
import { appsApplicationLabel } from './presenters.ts';

export type AppsControlAction = 'stop' | 'start' | 'restart' | 'delete';

export type AppsUnitController = (input: {
  readonly action: AppsControlAction;
  readonly units: readonly string[];
  readonly signal?: AbortSignal;
}) => Promise<AppsUnitControlResult>;

export interface AppsPendingAction {
  readonly action: AppsControlAction;
  readonly label: string;
  readonly summary: string;
  readonly execution:
    | {
        readonly kind: 'operator-restart';
        readonly frozen: HostAppsRestartObservation;
      }
    | {
        readonly kind: 'units';
        readonly units: readonly string[];
      };
}

const STOPPABLE_STATES: ReadonlySet<HostAppRow['state']> = new Set([
  'running',
  'starting',
  'degraded',
  'crash-looping',
  'scheduled',
  'failed',
]);

const MANAGED_DELETE_REFUSAL =
  'Cannot delete managed production deployment from console; use release retire';

function isLocallyRemovableDevRow(row: HostAppRow): boolean {
  return (
    row.releaseSha === DEV_STAND_ZERO_RELEASE_SHA &&
    (row.identity.environment === 'development' ||
      row.identity.environment === 'quick-run')
  );
}

function formatActionVerb(action: AppsControlAction): string {
  if (action === 'stop') return 'Stop';
  if (action === 'start') return 'Start';
  if (action === 'delete') return 'Delete';
  return 'Restart';
}

function summarizeRoleNames(rows: readonly HostAppRow[]): string {
  const names = rows.map((row) => row.process);
  if (names.length <= 4) return names.join(', ');
  return `${names.slice(0, 3).join(', ')}, +${names.length - 3} more`;
}

const REMOTE_CONTROL_REFUSAL =
  'Remote node control is disabled; switch to the host directly';

/** Plan a confirmed stop/start/restart action for the currently selected group or process. */
export function planAppsControlAction(
  model: AppsConsoleModel,
  action: AppsControlAction,
):
  | { readonly kind: 'ready'; readonly pending: AppsPendingAction }
  | { readonly kind: 'refused'; readonly message: string } {
  const current = selectedAppsItem(model);
  if (!current) {
    return { kind: 'refused', message: 'No process or group selected.' };
  }

  if (model.nodeMode === 'single' && model.activeNodeAlias !== 'local') {
    return { kind: 'refused', message: REMOTE_CONTROL_REFUSAL };
  }
  if (current.kind === 'row' && current.origin?.isRemote) {
    return { kind: 'refused', message: REMOTE_CONTROL_REFUSAL };
  }
  if (current.kind === 'group' && current.group.hasRemoteRows) {
    return { kind: 'refused', message: REMOTE_CONTROL_REFUSAL };
  }

  if (current.kind === 'group') {
    const { alias, rows, hiddenCompletedRows } = current.group;
    if (action === 'delete') {
      const allGroupRows = [...rows, ...hiddenCompletedRows];
      if (!allGroupRows.every(isLocallyRemovableDevRow)) {
        return { kind: 'refused', message: MANAGED_DELETE_REFUSAL };
      }
      const units = [
        ...new Set(allGroupRows.flatMap((row) => (row.unit ? [row.unit] : []))),
      ];
      if (units.length === 0) {
        return { kind: 'refused', message: `${alias} has no removable service units.` };
      }
      const summary = `Delete ${alias} (${units.length} ${units.length === 1 ? 'unit' : 'units'}: ${summarizeRoleNames(allGroupRows)})`;
      return {
        kind: 'ready',
        pending: {
          action: 'delete',
          label: alias,
          summary,
          execution: { kind: 'units', units },
        },
      };
    }
    const controllable = rows.filter((row) => {
      const fact = model.nodeActivity?.appFacts.get(row.selector);
      return row.unit !== null && !isCompletedOneshot(row, fact, model.nodeActivity);
    });
    if (controllable.length === 0) {
      return {
        kind: 'refused',
        message: `${alias} has no controllable service units.`,
      };
    }
    let targets: HostAppRow[];
    if (action === 'stop') {
      targets = controllable.filter((row) => STOPPABLE_STATES.has(row.state));
      if (targets.length === 0) {
        return { kind: 'refused', message: `${alias} is already stopped` };
      }
    } else if (action === 'start') {
      targets = controllable.filter(
        (row) => row.state !== 'running' && row.state !== 'retired',
      );
      if (targets.length === 0) {
        return { kind: 'refused', message: `${alias} is already running` };
      }
    } else {
      targets = controllable.filter((row) => row.state !== 'retired');
      if (targets.length === 0) {
        return {
          kind: 'refused',
          message: `${alias} has no active processes to restart.`,
        };
      }
    }
    const units = [...new Set(targets.flatMap((row) => (row.unit ? [row.unit] : [])))];
    const summary = `${formatActionVerb(action)} ${alias} (${targets.length} ${targets.length === 1 ? 'process' : 'processes'}: ${summarizeRoleNames(targets)})`;
    return {
      kind: 'ready',
      pending: {
        action,
        label: alias,
        summary,
        execution: { kind: 'units', units },
      },
    };
  }

  const row = current.row;
  const label = appsApplicationLabel(row);
  const fact = model.nodeActivity?.appFacts.get(row.selector);
  const completedOneshot = isCompletedOneshot(row, fact, model.nodeActivity);

  if (action === 'delete') {
    if (!isLocallyRemovableDevRow(row)) {
      return { kind: 'refused', message: MANAGED_DELETE_REFUSAL };
    }
    if (!row.unit) {
      return {
        kind: 'refused',
        message: 'Delete unavailable: this process has no removable service unit.',
      };
    }
    return {
      kind: 'ready',
      pending: {
        action: 'delete',
        label,
        summary: `Delete ${label}`,
        execution: { kind: 'units', units: [row.unit] },
      },
    };
  }

  if (action === 'restart') {
    if (row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA && model.snapshot) {
      const frozen = observeHostAppsRestart(model.snapshot, row);
      if (frozen) {
        return {
          kind: 'ready',
          pending: {
            action: 'restart',
            label,
            summary: `Restart ${label}`,
            execution: { kind: 'operator-restart', frozen },
          },
        };
      }
    }
    if (!row.unit) {
      return {
        kind: 'refused',
        message: 'Restart unavailable: this process has no controllable service unit.',
      };
    }
    return {
      kind: 'ready',
      pending: {
        action: 'restart',
        label,
        summary: `Restart ${label}`,
        execution: { kind: 'units', units: [row.unit] },
      },
    };
  }

  if (!row.unit) {
    return {
      kind: 'refused',
      message: `${formatActionVerb(action)} unavailable: this process has no controllable service unit.`,
    };
  }
  if (action === 'stop') {
    if (completedOneshot) {
      return {
        kind: 'refused',
        message: `${label} is a completed oneshot job (already exited)`,
      };
    }
    if (!STOPPABLE_STATES.has(row.state)) {
      return { kind: 'refused', message: `${label} is already stopped` };
    }
    return {
      kind: 'ready',
      pending: {
        action: 'stop',
        label,
        summary: `Stop ${label}`,
        execution: { kind: 'units', units: [row.unit] },
      },
    };
  }

  if (row.state === 'running' && !completedOneshot) {
    return { kind: 'refused', message: `${label} is already running` };
  }
  return {
    kind: 'ready',
    pending: {
      action: 'start',
      label,
      summary: `Start ${label}`,
      execution: { kind: 'units', units: [row.unit] },
    },
  };
}

/** Describe the confirm or pending modal card for either catalog restarts or unit controls. */
export function describePendingControl(
  pending: AppsPendingAction | undefined,
  frozenLabel: string | undefined,
  isPending: boolean,
): {
  readonly title: string;
  readonly headline: string;
  readonly detail: string;
  readonly prompt: string;
  readonly footer: string;
} {
  if (!pending || pending.execution.kind === 'operator-restart') {
    const label = pending?.label ?? frozenLabel ?? 'observed target';
    return {
      title: isPending ? 'RESTART PENDING' : 'CONFIRM RESTART',
      headline: `${isPending ? 'Restart pending' : 'Restart'}: ${label}`,
      detail:
        'The accepted instance and immutable binding are checked by the runtime owner.',
      prompt: isPending
        ? 'Waiting for the runtime owner; navigation remains available.'
        : 'y confirm · n / Escape cancel',
      footer: isPending ? 'waiting on runtime owner' : 'y confirm · n / esc cancel',
    };
  }
  const verb = pending.action.toUpperCase();
  const isDelete = pending.action === 'delete';
  return {
    title: isPending ? `${verb} PENDING` : `CONFIRM ${verb}`,
    headline: isPending
      ? `${pending.summary} — ${isDelete ? 'removing…' : 'running…'}`
      : `${pending.summary}?`,
    detail: isDelete
      ? `Stops and removes owned unit files: ${pending.execution.units.join(', ')}`
      : `Units: ${pending.execution.units.join(', ')}`,
    prompt: isPending
      ? 'Waiting for the service manager; navigation remains available.'
      : 'y confirm · n / Escape cancel',
    footer: isPending ? 'waiting on service manager' : 'y confirm · n / esc cancel',
  };
}

async function runLinuxUnitControl(
  action: AppsControlAction,
  units: readonly string[],
  signal?: AbortSignal,
  hostOptions?: AppsDeleteHostOptions,
): Promise<AppsUnitControlResult> {
  if (action === 'delete') {
    return runLinuxUnitDelete(units, {
      ...hostOptions,
      ...(signal ? { signal } : {}),
    });
  }
  const error = validateSystemdUnits(units);
  if (error) return { status: 'failed', detail: error };
  const runSystemctl = hostOptions?.runSystemctl ?? defaultSystemctlRunner;

  try {
    if (action === 'start' || action === 'restart') {
      try {
        await runSystemctl(['reset-failed', '--', ...units], signal);
      } catch {
        // tolerates: reset-failed returns non-zero when units are not currently in failed state.
        if (signal?.aborted) return { status: 'cancelled' };
      }
    }
    const outcome = await runSystemctl([action, '--', ...units], signal);
    if (outcome.exitCode === 0) {
      if (action === 'stop') {
        // tolerates: reset-failed exits non-zero when units are not in failed state.
        await runSystemctl(['reset-failed', '--', ...units], signal).catch(
          () => undefined,
        );
      }
      return { status: 'ok' };
    }
    return {
      status: 'failed',
      detail:
        outcome.stderr ||
        outcome.stdout ||
        `systemctl ${action} exited with ${outcome.exitCode ?? outcome.signal ?? 'error'}`,
    };
  } catch (caught) {
    if (signal?.aborted) return { status: 'cancelled' };
    return {
      status: 'failed',
      detail: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

async function runDarwinUnitControl(
  action: AppsControlAction,
  units: readonly string[],
  signal?: AbortSignal,
  hostOptions?: AppsDeleteHostOptions,
): Promise<AppsUnitControlResult> {
  if (action === 'delete') {
    return runDarwinUnitDelete(units, {
      ...hostOptions,
      ...(signal ? { signal } : {}),
    });
  }
  const uid = hostOptions?.uid ?? process.getuid?.();
  if (uid === undefined) {
    return { status: 'unsupported', detail: 'macOS user domain uid is unavailable.' };
  }
  const agentsDir = hostOptions?.agentsDir ?? defaultDarwinLaunchdPaths().agentsDir;
  const targets: Array<{ readonly label: string; readonly plistPath: string }> = [];
  for (const unit of units) {
    const validated = validateDarwinUnit(unit);
    if ('error' in validated) return { status: 'failed', detail: validated.error };
    targets.push({
      label: validated.label,
      plistPath: path.join(agentsDir, `${validated.label}.plist`),
    });
  }

  const runLaunchctl: LaunchctlRunner =
    hostOptions?.runLaunchctl ??
    ((args, options) =>
      runFiniteCommand({
        argv: [LAUNCHCTL, ...args],
        cwd: '/',
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 256 * 1024 } },
        timeoutMs: options?.timeoutMs ?? 60_000,
        ...(signal ? { signal } : {}),
      }));

  let domain: string;
  try {
    domain = await resolveLaunchdUserDomain(uid, runLaunchctl);
  } catch (caught) {
    if (signal?.aborted) return { status: 'cancelled' };
    return {
      status: 'failed',
      detail: caught instanceof Error ? caught.message : String(caught),
    };
  }

  for (const target of targets) {
    const { label, plistPath } = target;
    try {
      if (action === 'stop') {
        await stopLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl,
        });
      } else if (action === 'restart') {
        await restartLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl,
        });
      } else {
        await loadAndStartLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl,
          startNow: true,
        });
      }
    } catch (caught) {
      if (signal?.aborted) return { status: 'cancelled' };
      return {
        status: 'failed',
        detail: caught instanceof Error ? caught.message : String(caught),
      };
    }
  }
  return { status: 'ok' };
}

/** Build the default host unit controller backed by `systemctl` (Linux) or `launchctl` (macOS). */
export function createDefaultAppsUnitController(
  platform: NodeJS.Platform = process.platform,
  hostOptions?: AppsDeleteHostOptions,
): AppsUnitController {
  return async ({ action, units, signal }) => {
    if (units.length === 0) {
      return { status: 'failed', detail: 'No target units declared.' };
    }
    if (platform === 'linux') {
      return runLinuxUnitControl(action, units, signal, hostOptions);
    }
    if (platform === 'darwin') {
      return runDarwinUnitControl(action, units, signal, hostOptions);
    }
    return {
      status: 'unsupported',
      detail: `Unit control is unsupported on ${platform}.`,
    };
  };
}
