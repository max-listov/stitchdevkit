import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import { runFiniteCommand } from '../../../src/command.ts';
import type {
  AppsControlAction,
  AppsControlAnswer,
  AppsControlSurface,
} from '../apps-control/contract.ts';
import {
  AppsControlAuditUnwritable,
  auditedAppsControl,
} from '../apps-control/journal.ts';
import {
  type ControlCaller,
  controlDevStand,
  controlQuickRun,
  DevStandDeclarationGone,
  standsOfUnits,
} from '../apps-control/methods.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { LAUNCHCTL } from '../supervisor/launchctl.ts';
import { QUICK_RUN_LAUNCHD_LABEL_PREFIX } from '../supervisor/launchd-labels.ts';
import {
  type LaunchctlRunner,
  loadAndStartLaunchdAgent,
  resolveLaunchdUserDomain,
  restartLaunchdAgent,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import { defaultDarwinLaunchdPaths } from '../supervisor/launchd-managed-plist.ts';
import type { AppsUnitController } from './console-control.ts';
import {
  type AppsRemoveHostOptions,
  type AppsUnitControlResult,
  defaultSystemctlRunner,
  runDarwinUnitRemove,
  runLinuxUnitRemove,
  validateDarwinUnit,
  validateSystemdUnits,
} from './console-remove.ts';

async function runLinuxUnitControl(
  action: AppsControlAction,
  units: readonly string[],
  signal?: AbortSignal,
  hostOptions?: AppsRemoveHostOptions,
): Promise<AppsUnitControlResult> {
  if (action === 'remove') {
    return runLinuxUnitRemove(units, {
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
  hostOptions?: AppsRemoveHostOptions,
): Promise<AppsUnitControlResult> {
  if (action === 'remove') {
    return runDarwinUnitRemove(units, {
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

function darwinUnitRefusal(units: readonly string[]): string | null {
  for (const unit of units) {
    const validated = validateDarwinUnit(unit);
    if ('error' in validated) return validated.error;
  }
  return null;
}

/** What the default controller can be given in place of the node's own paths and methods. */
export type AppsUnitControllerOptions = AppsRemoveHostOptions & {
  /** Where the request comes from, as the journal records it; the console by default. */
  readonly surface?: AppsControlSurface;
  /** Who asks, when the caller already knows; resolved from the process otherwise. */
  readonly actor?: Actor;
  /** The StitchWire service that made a typed call, as the node verified it. */
  readonly caller?: string;
  /** `stop` of a stand only: its roles stay down after a reboot too (`devkit dev down --persist`). */
  readonly persist?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The stand method (`devkit dev` in the stand's root); a test names its own. */
  readonly controlStand?: typeof controlDevStand;
  /** The quick-run method (`devkit process`); a test names its own. */
  readonly controlProcess?: typeof controlQuickRun;
};

/** Who asks, through which surface, as every method and the journal take it. */
function callerOf(options: AppsUnitControllerOptions | undefined): ControlCaller {
  return {
    surface: options?.surface ?? 'apps-console',
    ...(options?.actor ? { actor: options.actor } : {}),
    ...(options?.caller ? { caller: options.caller } : {}),
    ...(options?.env ? { env: options.env } : {}),
  };
}

/**
 * Units of dev stands, controlled by each stand's own method. The units are placed in the stand
 * they belong to and each stand gets one `devkit dev up|down|restart <roles>` in its root, so the
 * console takes the stand's dependency order, memory-pause guard and refusals instead of asking
 * systemd directly. Removing every unit of a stand is `devkit dev remove`; removing some of them,
 * or removing a stand whose declaration is gone, takes the units off by `remove` (`console-remove.ts`).
 * A unit no stand owns is refused before anything runs.
 */
async function controlStandUnits(input: {
  readonly action: AppsControlAction;
  readonly units: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly options: AppsUnitControllerOptions | undefined;
  readonly removeUnits: (units: readonly string[]) => Promise<AppsUnitControlResult>;
}): Promise<AppsUnitControlResult> {
  const { action, options, platform } = input;
  const launchdAgentsDir =
    platform === 'darwin'
      ? (options?.agentsDir ?? defaultDarwinLaunchdPaths().agentsDir)
      : undefined;
  const { stands, unplaced } = await standsOfUnits({
    units: input.units,
    platform,
    systemdUnitDir: options?.systemdUnitDir ?? '/etc/systemd/system',
    ...(launchdAgentsDir !== undefined ? { launchdAgentsDir } : {}),
  });
  if (unplaced.length > 0) {
    return {
      status: 'failed',
      detail: `Refused: ${unplaced.join(', ')} belong to no stand the node owns or declares.`,
    };
  }
  const control = options?.controlStand ?? controlDevStand;
  const details: string[] = [];
  for (const stand of stands) {
    const whole = stand.allUnits.every((unit) => stand.units.includes(unit));
    let answer: AppsControlAnswer;
    if (action === 'remove' && !whole) {
      answer = await input.removeUnits(stand.units);
    } else {
      try {
        answer = await control({
          root: stand.root,
          roles: stand.roles,
          action,
          ...(options?.persist ? { persist: true } : {}),
          ...callerOf(options),
        });
      } catch (error) {
        if (!(error instanceof DevStandDeclarationGone)) throw error;
        answer =
          action === 'remove'
            ? await input.removeUnits(stand.units)
            : { status: 'failed', detail: `${error.code}: ${error.message}` };
      }
    }
    if (answer.status !== 'ok') return answer;
    if (answer.detail) details.push(answer.detail);
  }
  return details.length > 0
    ? { status: 'ok', detail: details.join('\n') }
    : { status: 'ok' };
}

/** Extract ad-hoc process slug from either a systemd `.service` unit or macOS launchd label. */
function adHocNameFromUnit(unit: string): string {
  if (unit.startsWith(QUICK_RUN_LAUNCHD_LABEL_PREFIX)) {
    return unit.slice(QUICK_RUN_LAUNCHD_LABEL_PREFIX.length);
  }
  return unit.replace(/\.service$/, '');
}

/** Units of ad-hoc processes, controlled by the lifecycle `devkit process` calls. */
async function controlQuickRunUnits(input: {
  readonly action: AppsControlAction;
  readonly units: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly stateRoot: string;
  readonly options: AppsUnitControllerOptions | undefined;
}): Promise<AppsUnitControlResult> {
  const control = input.options?.controlProcess ?? controlQuickRun;
  for (const unit of input.units) {
    const answer = await control({
      name: adHocNameFromUnit(unit),
      action: input.action,
      platform: input.platform,
      stateRoot: input.stateRoot,
      ...(input.options?.persist ? { persist: true } : {}),
      ...callerOf(input.options),
    });
    if (answer.status !== 'ok') return answer;
  }
  return { status: 'ok' };
}

/**
 * Build the default host unit controller.
 *
 * On both Linux and macOS, a dev stand is controlled by `devkit dev` in its root and an ad-hoc
 * process by its lifecycle (`controlStandUnits`, `controlQuickRunUnits`): the console has no
 * second way to act on what DevKit owns. Other units go to `systemctl` or `launchctl`. A request
 * whose unit names are refused never reaches the service manager or the journal. Every other
 * request is written to the node's application control journal before and after it runs, and one
 * the journal cannot record is refused.
 */
export function createDefaultAppsUnitController(
  platform: NodeJS.Platform = process.platform,
  hostOptions?: AppsUnitControllerOptions,
): AppsUnitController {
  return async ({ action, units, target, signal }) => {
    if (units.length === 0) {
      return { status: 'failed', detail: 'No target units declared.' };
    }
    if (platform !== 'linux' && platform !== 'darwin') {
      return {
        status: 'unsupported',
        detail: `Unit control is unsupported on ${platform}.`,
      };
    }
    const refusal =
      platform === 'linux' ? validateSystemdUnits(units) : darwinUnitRefusal(units);
    if (refusal) return { status: 'failed', detail: refusal };
    const stateRoot =
      hostOptions?.stateRoot ?? hostAppsPlatformPaths({ platform }).stateRoot;
    const direct = async (
      direct: AppsControlAction,
      directUnits: readonly string[],
    ): Promise<AppsUnitControlResult> => {
      try {
        return await auditedAppsControl(
          {
            stateRoot,
            action: direct,
            target: target ?? {
              kind: 'units',
              id: directUnits.join(' '),
              roles: [],
              units: [...directUnits],
            },
            ...callerOf(hostOptions),
          },
          () =>
            platform === 'linux'
              ? runLinuxUnitControl(direct, directUnits, signal, hostOptions)
              : runDarwinUnitControl(direct, directUnits, signal, hostOptions),
          (result) => ({ outcome: result.status, detail: result.detail }),
        );
      } catch (error) {
        if (error instanceof AppsControlAuditUnwritable) {
          return { status: 'failed', detail: error.message };
        }
        throw error;
      }
    };
    if (target?.kind === 'dev-stand') {
      return controlStandUnits({
        action,
        units,
        platform,
        options: hostOptions,
        removeUnits: (removed) => direct('remove', removed),
      });
    }
    if (target?.kind === 'ad-hoc' || target?.kind === 'quick-run') {
      return controlQuickRunUnits({
        action,
        units,
        platform,
        stateRoot,
        options: hostOptions,
      });
    }
    return direct(action, units);
  };
}
