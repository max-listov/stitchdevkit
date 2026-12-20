import type { AppsControlAction, AppsControlTarget } from '../apps-control/contract.ts';
import type { HostAppRow } from '../host-apps/contract.ts';
import {
  type HostAppsRestartObservation,
  observeHostAppsRestart,
} from '../host-apps/restart-observation.ts';
import {
  appsGroupChildLabel,
  appsGroupChildLabels,
  isAdHocRow,
} from './console-group-identity.ts';
import { type AppsConsoleModel, selectedAppsItem } from './console-model.ts';
import type { AppsUnitControlResult } from './console-remove.ts';
import { isCompletedOneshot } from './console-telemetry.ts';
import { appsApplicationLabel } from './presenters.ts';

export type AppsUnitController = (input: {
  readonly action: AppsControlAction;
  readonly units: readonly string[];
  /** The application the units belong to, as the control journal records it; the units alone without one. */
  readonly target?: AppsControlTarget;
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
        readonly target: AppsControlTarget;
      };
}

/** What the control journal names for the rows a console action reaches. */
function controlTargetOf(
  label: string,
  rows: readonly HostAppRow[],
  units: readonly string[],
): AppsControlTarget {
  const managements = new Set(rows.map((row) => row.management));
  const kind =
    managements.size === 1 && managements.has('ad-hoc')
      ? 'ad-hoc'
      : managements.size === 1 && managements.has('declared')
        ? 'dev-stand'
        : 'deployment';
  return {
    kind,
    id: label,
    roles: [
      ...new Set(rows.map((row) => (isAdHocRow(row) ? row.alias : row.process))),
    ].slice(0, 64),
    units: [...units].slice(0, 64),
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

const MANAGED_REMOVE_REFUSAL =
  'Cannot remove managed production deployment from console; use release retire';

function isLocallyRemovableDevRow(row: HostAppRow): boolean {
  return row.management !== 'release';
}

function formatActionVerb(action: AppsControlAction): string {
  if (action === 'stop') return 'Stop';
  if (action === 'start') return 'Start';
  if (action === 'remove') return 'Remove';
  return 'Restart';
}

function summarizeRoleNames(
  rows: readonly HostAppRow[],
  parentAlias: string | null = null,
): string {
  const labels = appsGroupChildLabels(rows, parentAlias);
  const names = rows.map(
    (row) => labels.get(row.selector) ?? appsGroupChildLabel(row, parentAlias),
  );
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
    if (action === 'remove') {
      const allGroupRows = [...rows, ...hiddenCompletedRows];
      if (!allGroupRows.every(isLocallyRemovableDevRow)) {
        return { kind: 'refused', message: MANAGED_REMOVE_REFUSAL };
      }
      const units = [
        ...new Set(allGroupRows.flatMap((row) => (row.unit ? [row.unit] : []))),
      ];
      if (units.length === 0) {
        return { kind: 'refused', message: `${alias} has no removable service units.` };
      }
      const summary = `Remove ${alias} (${units.length} ${units.length === 1 ? 'unit' : 'units'}: ${summarizeRoleNames(allGroupRows, alias)})`;
      return {
        kind: 'ready',
        pending: {
          action: 'remove',
          label: alias,
          summary,
          execution: {
            kind: 'units',
            units,
            target: controlTargetOf(alias, allGroupRows, units),
          },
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
    const summary = `${formatActionVerb(action)} ${alias} (${targets.length} ${targets.length === 1 ? 'process' : 'processes'}: ${summarizeRoleNames(targets, alias)})`;
    return {
      kind: 'ready',
      pending: {
        action,
        label: alias,
        summary,
        execution: {
          kind: 'units',
          units,
          target: controlTargetOf(alias, targets, units),
        },
      },
    };
  }

  const row = current.row;
  const label = appsApplicationLabel(row);
  const fact = model.nodeActivity?.appFacts.get(row.selector);
  const completedOneshot = isCompletedOneshot(row, fact, model.nodeActivity);

  if (action === 'remove') {
    if (!isLocallyRemovableDevRow(row)) {
      return { kind: 'refused', message: MANAGED_REMOVE_REFUSAL };
    }
    if (!row.unit) {
      return {
        kind: 'refused',
        message: 'Remove unavailable: this process has no removable service unit.',
      };
    }
    return {
      kind: 'ready',
      pending: {
        action: 'remove',
        label,
        summary: `Remove ${label}`,
        execution: {
          kind: 'units',
          units: [row.unit],
          target: controlTargetOf(label, [row], [row.unit]),
        },
      },
    };
  }

  if (action === 'restart') {
    if (row.management === 'release' && model.snapshot) {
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
        execution: {
          kind: 'units',
          units: [row.unit],
          target: controlTargetOf(label, [row], [row.unit]),
        },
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
        execution: {
          kind: 'units',
          units: [row.unit],
          target: controlTargetOf(label, [row], [row.unit]),
        },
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
      execution: {
        kind: 'units',
        units: [row.unit],
        target: controlTargetOf(label, [row], [row.unit]),
      },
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
  const isRemove = pending.action === 'remove';
  return {
    title: isPending ? `${verb} PENDING` : `CONFIRM ${verb}`,
    headline: isPending
      ? `${pending.summary} — ${isRemove ? 'removing…' : 'running…'}`
      : `${pending.summary}?`,
    detail: isRemove
      ? `Stops and removes owned unit files: ${pending.execution.units.join(', ')}`
      : `Units: ${pending.execution.units.join(', ')}`,
    prompt: isPending
      ? 'Waiting for the service manager; navigation remains available.'
      : 'y confirm · n / Escape cancel',
    footer: isPending ? 'waiting on service manager' : 'y confirm · n / esc cancel',
  };
}
