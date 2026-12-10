import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  isMissing,
  mkdirExactMode,
  parseJsonOrNull,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../state-lock.ts';
import {
  DevStandIdSchema,
  type DevStandPinOutcome,
  DevStandPinOutcomeSchema,
  type DevStandStoredState,
  NODE_DEV_STANDS_POLICY_FILE,
  type NodeDevStandDeclaration,
  type NodeDevStandsPolicy,
  NodeDevStandsPolicySchema,
  type NodeDevStandsState,
  NodeDevStandsStateSchema,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import { resolveOmittedStandRoles } from './unit-roles.ts';

const INFRASTRUCTURE_PREFIXES: readonly string[] = ['stitchdevkit-', 'stitchwire'];

function matchesInfrastructure(name: string | undefined): boolean {
  if (!name) return false;
  return INFRASTRUCTURE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function normalizeUnitName(unit: string): string {
  return unit.endsWith('.service') ? unit.slice(0, -'.service'.length) : unit;
}

/** Whether a stand is permanent by declaration, policy list or built-in infrastructure guard. */
export function isStandPermanent(
  policy: NodeDevStandsPolicy,
  stand: NodeDevStandDeclaration,
): boolean {
  if (stand.permanent) return true;
  if (matchesInfrastructure(stand.id) || matchesInfrastructure(stand.projectId))
    return true;
  const projects = new Set(policy.permanentServices?.projects ?? []);
  const units = new Set(
    (policy.permanentServices?.units ?? []).map((entry) => normalizeUnitName(entry)),
  );
  if (projects.has(stand.projectId) || projects.has(stand.id)) return true;
  for (const role of stand.roles) {
    if (matchesInfrastructure(role.unit) || units.has(normalizeUnitName(role.unit)))
      return true;
  }
  return false;
}

/** Resolves the sibling `dev-stands.json` path next to the node's `apps-profile.json`. */
export async function devStandsPolicyFile(profileFile?: string): Promise<string> {
  const resolvedProfile = await resolveHostAppsProfileFile(
    profileFile ? { profileFile } : {},
  );
  return path.join(path.dirname(resolvedProfile), NODE_DEV_STANDS_POLICY_FILE);
}

function collectStandsWithoutRoles(rawJson: unknown): Set<string> {
  const omitted = new Set<string>();
  if (typeof rawJson !== 'object' || rawJson === null) return omitted;
  const stands = Reflect.get(rawJson, 'stands');
  if (!Array.isArray(stands)) return omitted;
  for (const entry of stands) {
    if (typeof entry !== 'object' || entry === null) continue;
    const id = Reflect.get(entry, 'id');
    const roles = Reflect.get(entry, 'roles');
    if (typeof id === 'string' && roles === undefined) {
      omitted.add(id);
    }
  }
  return omitted;
}

/** Reads `dev-stands.json` beside `apps-profile.json`. Absent -> `null`; malformed/unreadable -> fail-closed error. */
export async function readNodeDevStandsPolicy(
  profileFile?: string,
  options: { systemdUnitDir?: string | null } = {},
): Promise<NodeDevStandsPolicy | null> {
  const file = await devStandsPolicyFile(profileFile);
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new DevStandError('policy-unreadable', `dev stands policy IO failed: ${file}`, {
      cause: error,
    });
  });
  if (raw === null) return null;
  const rawJson = parseJsonOrNull(raw);
  const parsed = NodeDevStandsPolicySchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new DevStandError(
      'policy-unreadable',
      `${file} is not a valid node-dev-stands-policy/v1 document: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  }
  const omittedRolesStandIds = collectStandsWithoutRoles(rawJson);
  const stands = await resolveOmittedStandRoles({
    stands: parsed.data.stands,
    omittedRolesStandIds,
    systemdUnitDir: options.systemdUnitDir,
  });
  return { ...parsed.data, stands };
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
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new DevStandError('state-unreadable', `dev stands state IO failed: ${file}`, {
      cause: error,
    });
  });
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
 *
 * A pin that arrives while the stand is being parked waits for the park to end and then holds a
 * cold stand; it cannot land between the stop of the roles and the removal of their files. One
 * that waits longer than the node lets a writer queue is told the stand is busy, in the words of
 * this domain.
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

/** Places a timed hold/pin on a declared dev stand so neither manual park nor idle sweep can park it. */
export async function pinDevStand(input: {
  standId: string;
  until: string;
  reason: string;
  setBy: string;
  profileFile?: string;
  stateRoot?: string;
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
  const policy = await readNodeDevStandsPolicy(input.profileFile);
  if (!policy) {
    return DevStandPinOutcomeSchema.parse({
      status: 'unavailable',
      standId: input.standId,
      reason: 'dev stands policy is not configured on this node',
    });
  }
  if (!policy.stands.some((stand) => stand.id === input.standId)) {
    return DevStandPinOutcomeSchema.parse({
      status: 'not-found',
      standId: input.standId,
      reason: `dev stand "${input.standId}" is not declared in node policy`,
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

/** Removes an active hold/pin on a declared dev stand. */
export async function unpinDevStand(input: {
  standId: string;
  profileFile?: string;
  stateRoot?: string;
  now?: () => Date;
}): Promise<DevStandPinOutcome> {
  assertValidStandId(input.standId);
  const policy = await readNodeDevStandsPolicy(input.profileFile);
  if (!policy) {
    return DevStandPinOutcomeSchema.parse({
      status: 'unavailable',
      standId: input.standId,
      reason: 'dev stands policy is not configured on this node',
    });
  }
  if (!policy.stands.some((stand) => stand.id === input.standId)) {
    return DevStandPinOutcomeSchema.parse({
      status: 'not-found',
      standId: input.standId,
      reason: `dev stand "${input.standId}" is not declared in node policy`,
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
  now?: () => Date;
}): Promise<{ standId: string; extendedUntil: string }> {
  assertValidStandId(input.standId);
  if (!Number.isSafeInteger(input.seconds) || input.seconds <= 0) {
    throw new DevStandError(
      'pin-invalid',
      `extend duration must be a positive integer number of seconds: ${input.seconds}`,
    );
  }
  const policy = await readNodeDevStandsPolicy(input.profileFile);
  if (!policy) {
    throw new DevStandError(
      'policy-unreadable',
      'dev stands policy is not configured on this node',
    );
  }
  if (!policy.stands.some((stand) => stand.id === input.standId)) {
    throw new DevStandError(
      'stand-not-found',
      `dev stand "${input.standId}" is not declared in node policy`,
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
