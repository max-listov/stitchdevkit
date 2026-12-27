import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing, lstatOrNullSync } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { isReservedInfrastructureName } from '../../contract/reserved-names.ts';
import type { DevStandLifecycle } from '../../dev-stand/lifecycle-contract.ts';
import { loadDevStandPassportsByRoot } from '../../host-apps/dev-stand-discovery.ts';
import { systemdUnitDirectory } from '../../host-apps/job-directories.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../state-lock.ts';
import { discoverCheckoutStands, unitReferencedPaths } from './checkouts.ts';
import {
  DevStandIdSchema,
  type DevStandPinOutcome,
  DevStandPinOutcomeSchema,
  type DevStandStoredState,
  type NodeDevStandDeclaration,
  type NodeDevStandsConfig,
  type NodeDevStandsState,
  NodeDevStandsStateSchema,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import { readDevStandParkingPolicy } from './parking-policy.ts';
import { type DiscoveredUnitRole, scanDevStandUnitRoles } from './unit-roles.ts';

const DEFAULT_IDLE_AFTER_SECONDS = 3_600;
const MAX_ROLES_PER_STAND = 32;

function normalizeUnitName(unit: string): string {
  return unit.endsWith('.service') ? unit.slice(0, -'.service'.length) : unit;
}

/** Whether a stand is permanent by declaration, parking policy list or built-in infrastructure guard. */
export function isStandPermanent(
  config: Pick<NodeDevStandsConfig, 'permanentServices'>,
  stand: NodeDevStandDeclaration,
): boolean {
  if (stand.permanent) return true;
  if (
    isReservedInfrastructureName(stand.id) ||
    isReservedInfrastructureName(stand.projectId)
  )
    return true;
  const projects = new Set(config.permanentServices.projects);
  const units = new Set(
    config.permanentServices.units.map((entry) => normalizeUnitName(entry)),
  );
  if (projects.has(stand.projectId) || projects.has(stand.id)) return true;
  for (const role of stand.roles) {
    if (
      isReservedInfrastructureName(role.unit) ||
      units.has(normalizeUnitName(role.unit))
    )
      return true;
  }
  return false;
}

function canonicalizeRoot(projectRoot: string): string {
  try {
    const stats = lstatOrNullSync(projectRoot);
    if (stats === null || stats.isSymbolicLink()) return path.resolve(projectRoot);
    return realpathSync(projectRoot);
  } catch {
    // tolerates: a stand whose checkout moved or is temporarily absent still compares by resolved path.
    return path.resolve(projectRoot);
  }
}

interface GroupedStand {
  standId: string;
  root: string;
  canonicalRoot: string;
  lifecycle: DevStandLifecycle | null;
  lifecycleCanonical: string | null;
  roles: DiscoveredUnitRole['role'][];
}

/**
 * Discover all installed `devkit dev` stands on this node from `[X-StitchDevKit-DevStand]` units,
 * enriched with `.passport.json` project identity and optional parking policy from
 * `stand-parking` (`autoPark`, `permanentServices`, `checkouts`), followed by the
 * checkouts that policy names as stands without roles (`checkouts.ts`).
 * Fails closed on malformed `stand-parking`, unreadable unit directory, invalid unit
 * `Lifecycle=` metadata, or conflicting roots/lifecycle metadata for the same stand id.
 */
export async function discoverNodeDevStands(
  profileFile?: string,
  options: { systemdUnitDir?: string | null } = {},
): Promise<NodeDevStandsConfig> {
  const unitDir = systemdUnitDirectory({ ...options, profileFile });
  const config = await discoverNodeUnitStands(profileFile, { systemdUnitDir: unitDir });
  if (config.checkouts === null) return config;
  return {
    ...config,
    stands: [
      ...config.stands,
      ...(await discoverCheckoutStands({
        policy: config.checkouts,
        stands: config.stands,
        usedPaths: unitDir === null ? [] : await unitReferencedPaths(unitDir),
      })),
    ],
  };
}

/** The stands installed as `[X-StitchDevKit-DevStand]` units, without the policy's checkouts. */
export async function discoverNodeUnitStands(
  profileFile?: string,
  options: { systemdUnitDir?: string | null } = {},
): Promise<NodeDevStandsConfig> {
  const resolvedProfile = await resolveHostAppsProfileFile(
    profileFile ? { profileFile } : {},
  );
  const policyDir = path.dirname(resolvedProfile);
  const parkingPolicy = await readDevStandParkingPolicy(policyDir);
  const autoPark = parkingPolicy?.autoPark ?? {
    enabled: false,
    defaultIdleAfterSeconds: DEFAULT_IDLE_AFTER_SECONDS,
  };
  const permanentServices = parkingPolicy?.permanentServices ?? {
    projects: [],
    units: [],
  };
  const parkingPolicyConfigured = parkingPolicy !== null;
  const checkouts = parkingPolicy?.checkouts ?? null;

  const unitDir = systemdUnitDirectory({ ...options, profileFile });
  if (unitDir === null) {
    return {
      parkingPolicyConfigured,
      autoPark,
      permanentServices,
      checkouts,
      stands: [],
    };
  }
  const discovered = await scanDevStandUnitRoles(unitDir);
  if (discovered.length === 0) {
    return {
      parkingPolicyConfigured,
      autoPark,
      permanentServices,
      checkouts,
      stands: [],
    };
  }

  const canonicalByRawRoot = new Map<string, string>();
  for (const rawRoot of new Set(discovered.map((entry) => entry.root))) {
    canonicalByRawRoot.set(rawRoot, canonicalizeRoot(rawRoot));
  }

  const byStandId = new Map<string, GroupedStand>();
  for (const entry of discovered) {
    const canonicalRoot = canonicalByRawRoot.get(entry.root) ?? path.resolve(entry.root);
    const existing = byStandId.get(entry.standId);
    if (!existing) {
      byStandId.set(entry.standId, {
        standId: entry.standId,
        root: entry.root,
        canonicalRoot,
        lifecycle: entry.lifecycle,
        lifecycleCanonical: entry.lifecycleCanonical,
        roles: [entry.role],
      });
      continue;
    }
    if (existing.canonicalRoot !== canonicalRoot) {
      throw new DevStandError(
        'policy-unreadable',
        `conflicting project roots for dev stand "${entry.standId}": "${existing.root}" vs "${entry.root}"`,
      );
    }
    if (existing.lifecycleCanonical !== entry.lifecycleCanonical) {
      throw new DevStandError(
        'policy-unreadable',
        `conflicting lifecycle metadata across units of dev stand "${entry.standId}"`,
      );
    }
    existing.roles.push(entry.role);
  }

  const grouped = [...byStandId.values()].sort((left, right) =>
    left.standId.localeCompare(right.standId),
  );
  const passportsByRoot = await loadDevStandPassportsByRoot(
    grouped.map((entry) => ({
      unit: entry.roles[0]?.unit ?? `${entry.standId}.service`,
      validUnit: true,
      standId: entry.standId,
      declaredProjectId: null,
      projectRoot: entry.root,
      roleId: entry.roles[0]?.id ?? 'default',
      timer: null,
      management: 'declared',
    })),
  );

  const stands: NodeDevStandDeclaration[] = grouped.map((entry) => {
    if (entry.roles.length > MAX_ROLES_PER_STAND) {
      throw new DevStandError(
        'policy-unreadable',
        `dev stand "${entry.standId}" has ${entry.roles.length} installed roles, exceeding the ${MAX_ROLES_PER_STAND} role ceiling`,
      );
    }
    const passport = passportsByRoot.get(entry.root);
    const projectId = passport?.projectId ?? entry.standId;
    const roles = [...entry.roles].sort(
      (a, b) => a.id.localeCompare(b.id) || a.unit.localeCompare(b.unit),
    );
    const lifecycle = entry.lifecycle;
    return {
      id: entry.standId,
      projectId,
      projectRoot: entry.root,
      permanent: lifecycle?.permanent ?? false,
      recoverablePaths: lifecycle?.recoverablePaths ?? ['node_modules'],
      roles,
      ...(lifecycle?.wake !== undefined ? { wake: lifecycle.wake } : {}),
      ...(lifecycle?.activity !== undefined ? { activity: lifecycle.activity } : {}),
    };
  });

  return {
    parkingPolicyConfigured,
    autoPark,
    permanentServices,
    checkouts,
    stands,
  };
}

/** Resolves the state root used for dev-stands state and locks. */
export async function resolveDevStandsStateRoot(input: {
  profileFile?: string;
  stateRoot?: string;
}): Promise<string> {
  if (input.stateRoot) return path.resolve(input.stateRoot);
  const profile = await readHostAppsProfile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  return profile.stateRoot;
}

function devStandsStateFile(stateRoot: string): string {
  return path.join(stateRoot, 'dev-stands', 'state.json');
}

/** Reads `<stateRoot>/dev-stands/state.json`. Absent -> empty state; corrupt/unreadable -> fail-closed error. */
export async function readDevStandsState(stateRoot: string): Promise<NodeDevStandsState> {
  const file = devStandsStateFile(stateRoot);
  let raw: string | null;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error: unknown) {
    if (isMissing(error)) {
      raw = null;
    } else {
      throw new DevStandError('state-unreadable', `dev stands state IO failed: ${file}`, {
        cause: error,
      });
    }
  }
  if (raw === null) return { schema: 'node-dev-stands-state/v1', stands: {} };
  const parsed = NodeDevStandsStateSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    throw new DevStandError(
      'state-unreadable',
      `${file} is corrupt or does not match node-dev-stands-state/v1`,
    );
  }
  return parsed.data;
}

/** Atomically reads, mutates and writes `<stateRoot>/dev-stands/state.json` under the `dev-stands` lock. */
export async function mutateDevStandsState<T>(
  stateRoot: string,
  mutator: (state: NodeDevStandsState) => T | Promise<T>,
): Promise<T> {
  return withNodeStateLock({ stateRoot, name: 'dev-stands' }, async () => {
    const state = await readDevStandsState(stateRoot);
    const result = await mutator(state);
    const validated = NodeDevStandsStateSchema.parse(state);
    const file = devStandsStateFile(stateRoot);
    await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(validated, null, 2)}\n`, {
      mode: 0o640,
      durability: 'directory',
    });
    return result;
  });
}

function defaultStoredState(nowIso: string): DevStandStoredState {
  return {
    state: 'unknown',
    since: nowIso,
    pin: null,
    extendedUntil: null,
    lastPark: null,
    lastWake: null,
  };
}

/**
 * One operation on one stand at a time: park, wake, pin, unpin and extend all pass through here.
 */
export async function withDevStandLock<T>(
  stateRoot: string,
  standId: string,
  action: () => Promise<T>,
  /** How long to queue behind the operation that holds the stand; the node's own wait by default. */
  waitMs?: number,
): Promise<T> {
  try {
    return await withNodeStateLock(
      {
        stateRoot,
        name: `dev-stand-${standId}`,
        ...(waitMs === undefined ? {} : { waitMs }),
      },
      action,
    );
  } catch (cause) {
    if (cause instanceof NodeStateLockTimeoutError)
      throw new DevStandError(
        'stand-busy',
        `dev stand "${standId}" is held by another operation on this node`,
        { cause },
      );
    throw cause;
  }
}

function assertValidStandId(standId: string): void {
  if (!DevStandIdSchema.safeParse(standId).success) {
    throw new DevStandError('pin-invalid', `dev stand id is invalid: ${standId}`);
  }
}

/** Places a timed hold/pin on an installed dev stand so neither manual park nor idle sweep can park it. */
export async function pinDevStand(input: {
  standId: string;
  until: string;
  reason: string;
  setBy: string;
  profileFile?: string;
  stateRoot?: string;
  systemdUnitDir?: string | null;
  now?: () => Date;
}): Promise<DevStandPinOutcome> {
  assertValidStandId(input.standId);
  const now = (input.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const trimmedReason = input.reason.trim();
  if (!trimmedReason || !UtcInstantSchema.safeParse(input.until).success) {
    return DevStandPinOutcomeSchema.parse({
      status: 'invalid',
      standId: input.standId,
      reason: 'pin requires a valid UTC instant and non-empty reason',
    });
  }
  if (Date.parse(input.until) <= now.getTime()) {
    return DevStandPinOutcomeSchema.parse({
      status: 'invalid',
      standId: input.standId,
      reason: 'pin expiry must be in the future',
    });
  }
  const config = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  if (!config.stands.some((stand) => stand.id === input.standId)) {
    return DevStandPinOutcomeSchema.parse({
      status: 'not-found',
      standId: input.standId,
      reason: `dev stand "${input.standId}" is not installed on this node`,
    });
  }
  const stateRoot = await resolveDevStandsStateRoot(input);
  const pin = {
    until: input.until,
    reason: trimmedReason,
    setBy: input.setBy,
    setAt: nowIso,
  };
  await withDevStandLock(stateRoot, input.standId, async () => {
    await mutateDevStandsState(stateRoot, (state) => {
      const existing = state.stands[input.standId] ?? defaultStoredState(nowIso);
      state.stands[input.standId] = {
        ...existing,
        state: 'pinned',
        since: nowIso,
        pin,
      };
    });
  });
  return DevStandPinOutcomeSchema.parse({
    status: 'pinned',
    standId: input.standId,
    pin,
  });
}

/** Removes an active hold/pin on an installed dev stand. */
export async function unpinDevStand(input: {
  standId: string;
  profileFile?: string;
  stateRoot?: string;
  systemdUnitDir?: string | null;
  now?: () => Date;
}): Promise<DevStandPinOutcome> {
  assertValidStandId(input.standId);
  const config = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  if (!config.stands.some((stand) => stand.id === input.standId)) {
    return DevStandPinOutcomeSchema.parse({
      status: 'not-found',
      standId: input.standId,
      reason: `dev stand "${input.standId}" is not installed on this node`,
    });
  }
  const stateRoot = await resolveDevStandsStateRoot(input);
  const nowIso = (input.now ?? (() => new Date()))().toISOString();
  await withDevStandLock(stateRoot, input.standId, async () => {
    await mutateDevStandsState(stateRoot, (state) => {
      const existing = state.stands[input.standId];
      if (!existing) return;
      state.stands[input.standId] = {
        ...existing,
        pin: null,
        ...(existing.state === 'pinned' ? { state: 'hot', since: nowIso } : {}),
      };
    });
  });
  return DevStandPinOutcomeSchema.parse({
    status: 'unpinned',
    standId: input.standId,
  });
}

/** Extends a dev stand's activity window by `seconds` without placing a permanent pin. */
export async function extendDevStand(input: {
  standId: string;
  seconds: number;
  profileFile?: string;
  stateRoot?: string;
  systemdUnitDir?: string | null;
  now?: () => Date;
}): Promise<{ standId: string; extendedUntil: string }> {
  assertValidStandId(input.standId);
  if (!Number.isSafeInteger(input.seconds) || input.seconds <= 0) {
    throw new DevStandError(
      'pin-invalid',
      `extend duration must be a positive integer number of seconds: ${input.seconds}`,
    );
  }
  const config = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  if (!config.stands.some((stand) => stand.id === input.standId)) {
    throw new DevStandError(
      'stand-not-found',
      `dev stand "${input.standId}" is not installed on this node`,
    );
  }
  const stateRoot = await resolveDevStandsStateRoot(input);
  const now = (input.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const extendedUntil = new Date(now.getTime() + input.seconds * 1_000).toISOString();
  await withDevStandLock(stateRoot, input.standId, async () => {
    await mutateDevStandsState(stateRoot, (state) => {
      const existing = state.stands[input.standId] ?? defaultStoredState(nowIso);
      state.stands[input.standId] = {
        ...existing,
        extendedUntil,
        ...(existing.state === 'idle' ? { state: 'hot', since: nowIso } : {}),
      };
    });
  });
  return { standId: input.standId, extendedUntil };
}
