import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import { readdirOrEmpty } from '../../../src/fs-presence.ts';
import { runDevkitDev } from '../dev-stand/bin.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import { findDevStandConfig } from '../dev-stand/discover.ts';
import type { DevStandHostDriver } from '../dev-stand/host-driver.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { parseDevStandOwnership } from '../dev-stand/ownership-section.ts';
import { listInstalledDevStandUnitsByRoot } from '../node/dev-stands/unit-roles.ts';
import { deleteQuickRun, restartQuickRun, stopQuickRun } from '../quick-run/lifecycle.ts';
import { parseLaunchdDevStandOwnership } from '../supervisor/launchd-managed-ownership.ts';
import {
  devStandLaunchdLabel,
  quickRunLaunchdLabel,
} from '../supervisor/launchd-managed-plist.ts';
import type {
  AppsControlAction,
  AppsControlAnswer,
  AppsControlSurface,
  AppsControlTarget,
} from './contract.ts';
import { auditedAppsControl, refusalDetail } from './journal.ts';

type Environment = Readonly<Record<string, string | undefined>>;

/** Who asks and through which surface; the journal records both. */
export interface ControlCaller {
  readonly surface: AppsControlSurface;
  readonly actor?: Actor;
  /** The StitchWire service that made a typed call, as the node verified it. */
  readonly caller?: string;
  readonly env?: Environment;
}

/** One stand the selected units belong to: the root it is declared in, and its roles among them. */
export interface StandOfUnits {
  readonly root: string;
  readonly roles: readonly string[];
  readonly units: readonly string[];
  /** Every unit the node knows for the stand at this root, installed or declared. */
  readonly allUnits: readonly string[];
}

/** The stand a unit/plist file says it belongs to, or null. */
async function ownershipOf(input: {
  readonly platform: NodeJS.Platform;
  readonly systemdUnitDir: string;
  readonly launchdAgentsDir?: string;
  readonly unit: string;
}): Promise<{ root: string; role: string } | null> {
  if (input.platform === 'darwin') {
    if (!input.launchdAgentsDir) return null;
    const filename = input.unit.endsWith('.plist') ? input.unit : `${input.unit}.plist`;
    const read = await readBoundedRegularFileNoFollow(
      path.join(input.launchdAgentsDir, filename),
    );
    if (read.status !== 'present') return null;
    const owned = parseLaunchdDevStandOwnership(read.bytes);
    return owned === null ? null : { root: owned.root, role: owned.role };
  }
  const read = await readBoundedRegularFileNoFollow(
    path.join(input.systemdUnitDir, input.unit),
  );
  if (read.status !== 'present') return null;
  const owned = parseDevStandOwnership(read.bytes);
  return owned === null ? null : { root: owned.root, role: owned.role };
}

async function listInstalledLaunchdStandLabelsByRoot(
  launchdAgentsDir: string,
  root: string,
): Promise<string[]> {
  const entries = await readdirOrEmpty(launchdAgentsDir);
  const labels: string[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.plist')) continue;
    const read = await readBoundedRegularFileNoFollow(path.join(launchdAgentsDir, name));
    if (read.status !== 'present') continue;
    const owned = parseLaunchdDevStandOwnership(read.bytes);
    if (owned !== null && path.resolve(owned.root) === path.resolve(root)) {
      labels.push(devStandLaunchdLabel(owned.unit));
    }
  }
  return labels;
}

/**
 * Place each unit or macOS launchd label in the stand it belongs to from its ownership marker.
 * Any unit without installed stand ownership is `unplaced`, and a request reaching one
 * is refused whole.
 */
export async function standsOfUnits(input: {
  readonly units: readonly string[];
  readonly systemdUnitDir: string;
  readonly platform?: NodeJS.Platform;
  readonly launchdAgentsDir?: string;
}): Promise<{ stands: StandOfUnits[]; unplaced: string[] }> {
  const platform = input.platform ?? 'linux';
  const byRoot = new Map<string, { roles: Set<string>; units: string[] }>();
  const unplaced: string[] = [];
  for (const unit of input.units) {
    const owned = await ownershipOf({
      platform,
      systemdUnitDir: input.systemdUnitDir,
      ...(input.launchdAgentsDir !== undefined
        ? { launchdAgentsDir: input.launchdAgentsDir }
        : {}),
      unit,
    });
    if (owned === null) {
      unplaced.push(unit);
      continue;
    }
    const stand = byRoot.get(owned.root) ?? { roles: new Set<string>(), units: [] };
    stand.roles.add(owned.role);
    stand.units.push(unit);
    byRoot.set(owned.root, stand);
  }
  const stands: StandOfUnits[] = [];
  for (const [root, stand] of byRoot) {
    const allUnits = new Set<string>();
    const installed =
      platform === 'darwin' && input.launchdAgentsDir !== undefined
        ? await listInstalledLaunchdStandLabelsByRoot(input.launchdAgentsDir, root)
        : await installedUnitsOfRoot(input.systemdUnitDir, root);
    for (const unit of installed) allUnits.add(unit);
    stands.push({
      root,
      roles: [...stand.roles].sort(),
      units: stand.units,
      allUnits: [...allUnits].sort(),
    });
  }
  return { stands, unplaced };
}

async function installedUnitsOfRoot(systemdUnitDir: string, root: string) {
  return listInstalledDevStandUnitsByRoot(systemdUnitDir, root);
}

function devVerb(action: AppsControlAction): string {
  if (action === 'start') return 'up';
  if (action === 'stop') return 'down';
  return action;
}

/** The last lines a command printed, as the detail of its answer. */
function tail(lines: readonly string[]): string | undefined {
  const text = lines.slice(-6).join('\n').trim();
  return text.length > 0 ? text.slice(-1_500) : undefined;
}

/** A stand whose declaration is no longer where its units say: the repository moved or is gone. */
export class DevStandDeclarationGone extends Error {
  readonly code = 'dev-stand-declaration-missing';
}

/**
 * Start, stop, restart or remove roles of a dev stand by the stand's own method, `devkit dev` in
 * the root it is declared in: the same dependency order, memory-pause guard, locks and refusals
 * as a person typing it there, and one journal record of the request under `surface`. `remove`
 * removes the whole stand. A root whose declaration is gone throws `DevStandDeclarationGone`, so
 * the caller decides what a stand without a declaration may still have done to it.
 */
export async function controlDevStand(
  input: ControlCaller & {
    readonly root: string;
    readonly roles: readonly string[];
    readonly action: AppsControlAction;
    /** `stop` only: the roles stay down after a reboot too (`devkit dev down --persist`). */
    readonly persist?: boolean;
  },
): Promise<AppsControlAnswer> {
  const found = await findDevStandConfig({ cwd: input.root }).catch((error: unknown) => {
    // tolerates: only a missing declaration; it is the stand whose repository moved or is gone.
    if (
      error instanceof DevStandRunnerRefusal &&
      error.code === 'dev-stand-declaration-missing'
    )
      return null;
    throw error;
  });
  if (found === null || path.resolve(found.projectRoot) !== path.resolve(input.root)) {
    throw new DevStandDeclarationGone(
      `no stand declaration in ${input.root}; its repository moved or is gone`,
    );
  }
  const lines: string[] = [];
  try {
    const code = await runDevkitDev({
      cwd: input.root,
      args:
        input.action === 'remove'
          ? ['remove']
          : [
              devVerb(input.action),
              ...input.roles,
              ...(input.persist && input.action === 'stop' ? ['--persist'] : []),
            ],
      write: (line) => lines.push(line),
      hostSurface: true,
      surface: input.surface,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.caller ? { caller: input.caller } : {}),
      ...(input.env ? { env: input.env } : {}),
    });
    const detail = tail(lines);
    return code === 0
      ? { status: 'ok', ...(detail ? { detail } : {}) }
      : { status: 'failed', ...(detail ? { detail } : {}) };
  } catch (error) {
    return { status: 'failed', detail: refusalDetail(error) };
  }
}

/**
 * Start, stop, restart or remove a quick run by its lifecycle, the one `devkit process` calls, with
 * one journal record of the request. A stopped quick run is started by restarting its unit, which
 * runs the command it was registered with.
 */
export async function controlQuickRun(
  input: ControlCaller & {
    readonly name: string;
    readonly action: AppsControlAction;
    readonly stateRoot: string;
    readonly platform?: NodeJS.Platform;
    readonly persist?: boolean;
    readonly driver?: DevStandHostDriver;
  },
): Promise<AppsControlAnswer> {
  const platform = input.platform ?? input.driver?.platform ?? process.platform;
  const unitName =
    platform === 'darwin' ? quickRunLaunchdLabel(input.name) : `${input.name}.service`;
  const target: AppsControlTarget = {
    kind: 'ad-hoc',
    id: input.name,
    roles: [],
    units: [unitName],
  };
  try {
    await auditedAppsControl(
      {
        stateRoot: input.stateRoot,
        action: input.action,
        surface: input.surface,
        target,
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.caller ? { caller: input.caller } : {}),
        ...(input.env ? { env: input.env } : {}),
      },
      async () => {
        const driverOpt = input.driver ? { driver: input.driver } : {};
        if (input.action === 'stop') {
          await stopQuickRun({
            name: input.name,
            ...(input.persist ? { persist: true } : {}),
            ...driverOpt,
          });
        } else if (input.action === 'remove') {
          await deleteQuickRun({ name: input.name, ...driverOpt });
        } else {
          await restartQuickRun({ name: input.name, ...driverOpt });
        }
      },
      () => ({ outcome: 'ok' }),
    );
    return { status: 'ok' };
  } catch (error) {
    return { status: 'failed', detail: refusalDetail(error) };
  }
}
