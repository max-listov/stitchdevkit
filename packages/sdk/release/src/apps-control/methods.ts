import path from 'node:path';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ReleaseActor } from '../../../src/release-actor.ts';
import { runDevkitDev } from '../dev-stand/bin.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import { findDevStandConfig } from '../dev-stand/discover.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { parseDevStandOwnership } from '../dev-stand/ownership-section.ts';
import { NODE_DEV_STANDS_POLICY_FILE } from '../node/dev-stands/contract.ts';
import { scanDevStandUnitRoles } from '../node/dev-stands/unit-roles.ts';
import { deleteQuickRun, restartQuickRun, stopQuickRun } from '../quick-run/lifecycle.ts';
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
  readonly actor?: ReleaseActor;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The roles `dev-stands.json` names by unit, with the root of the stand that names each. */
async function declaredRoles(
  policyDir: string,
): Promise<Map<string, { root: string; role: string }>> {
  const text = await readTextOrNull(path.join(policyDir, NODE_DEV_STANDS_POLICY_FILE));
  const document = text === null ? null : parseJsonOrNull(text);
  const roles = new Map<string, { root: string; role: string }>();
  if (!isRecord(document) || !Array.isArray(document.stands)) return roles;
  for (const stand of document.stands) {
    if (!isRecord(stand) || typeof stand.projectRoot !== 'string') continue;
    if (!Array.isArray(stand.roles)) continue;
    for (const role of stand.roles) {
      if (isRecord(role) && typeof role.unit === 'string' && typeof role.id === 'string')
        roles.set(role.unit, { root: stand.projectRoot, role: role.id });
    }
  }
  return roles;
}

/** The stand a unit file says it belongs to (`[X-StitchDevKit-DevStand]`), or null. */
async function ownershipOf(systemdUnitDir: string, unit: string) {
  const read = await readBoundedRegularFileNoFollow(path.join(systemdUnitDir, unit));
  return read.status === 'present' ? parseDevStandOwnership(read.bytes) : null;
}

/**
 * Place each unit in the stand it belongs to: its own ownership section when the file is there,
 * the role `dev-stands.json` declares for it when the file is gone. A unit neither names is
 * `unplaced`, and a request that reaches one is refused whole.
 */
export async function standsOfUnits(input: {
  readonly units: readonly string[];
  readonly systemdUnitDir: string;
  readonly policyDir: string;
}): Promise<{ stands: StandOfUnits[]; unplaced: string[] }> {
  const declared = await declaredRoles(input.policyDir);
  const byRoot = new Map<string, { roles: Set<string>; units: string[] }>();
  const unplaced: string[] = [];
  for (const unit of input.units) {
    const owned = await ownershipOf(input.systemdUnitDir, unit);
    const placed = owned
      ? { root: owned.root, role: owned.role }
      : (declared.get(unit) ?? null);
    if (placed === null) {
      unplaced.push(unit);
      continue;
    }
    const stand = byRoot.get(placed.root) ?? { roles: new Set<string>(), units: [] };
    stand.roles.add(placed.role);
    stand.units.push(unit);
    byRoot.set(placed.root, stand);
  }
  const stands: StandOfUnits[] = [];
  for (const [root, stand] of byRoot) {
    const allUnits = new Set<string>();
    for (const [unit, role] of declared) if (role.root === root) allUnits.add(unit);
    for (const unit of await installedUnitsOfRoot(input.systemdUnitDir, root))
      allUnits.add(unit);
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
  return (await scanDevStandUnitRoles(systemdUnitDir))
    .filter((entry) => entry.root === root)
    .map((entry) => entry.role.unit);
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
  },
): Promise<AppsControlAnswer> {
  const target: AppsControlTarget = {
    kind: 'quick-run',
    id: input.name,
    roles: [],
    units: [`${input.name}.service`],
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
        if (input.action === 'stop') await stopQuickRun({ name: input.name });
        else if (input.action === 'remove') await deleteQuickRun({ name: input.name });
        else await restartQuickRun({ name: input.name });
      },
      () => ({ outcome: 'ok' }),
    );
    return { status: 'ok' };
  } catch (error) {
    return { status: 'failed', detail: refusalDetail(error) };
  }
}
