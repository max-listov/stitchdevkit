import { lstatSync, readdirSync, type Stats } from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../../../src/index.ts';
import { readRunAdmissions } from '../../run/admission.ts';
import { admissionProcessIsHeld } from '../../run/admission-process.ts';
import { liveRunScopes } from '../../run/scope-census.ts';
import { ownCgroup } from '../../system/cgroup-memory.ts';
import { canonicalRepositoryPath } from '../../system/repository-path.ts';
import { readNodeRunPolicy } from '../run-policy.ts';
import type {
  DevStandActivityObservation,
  DevStandRoleObservation,
  DevStandState,
  DevStandStoredState,
  NodeDevStandDeclaration,
} from './contract.ts';
import { DEV_STAND_PARKING_PREFIX } from './recoverable-path-validation.ts';

const MAX_WALK_ENTRIES = 50_000;
const MAX_WALK_DEPTH = 24;
const SOURCE_ENTRIES_PER_TURN = 4_096;
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.vite',
  '.cache',
  'dist',
  'build',
  'out',
  '.output',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'logs',
  'tmp',
  '.tmp',
  '.DS_Store',
]);

const IGNORED_PATTERNS: readonly RegExp[] = [
  /^\.next-.+$/i,
  /\.log$/i,
  /\.log\..+$/i,
  /\.pid$/i,
  /\.pid\.instance\.json$/i,
  /\.sock$/i,
  /\.tsbuildinfo$/i,
];

function isIgnoredEntry(name: string, relativePath: string, extra: ReadonlySet<string>) {
  if (IGNORED_NAMES.has(name) || extra.has(relativePath)) return true;
  /* What an interrupted park left behind is not the stand's source. */
  if (name.startsWith(DEV_STAND_PARKING_PREFIX) && name !== DEV_STAND_PARKING_PREFIX)
    return true;
  return IGNORED_PATTERNS.some((pattern) => pattern.test(name));
}

function normalizeRelativeSet(paths: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const item of paths) {
    try {
      result.add(canonicalRepositoryPath(item));
    } catch {
      // tolerates: invalid ignored path cannot match a valid relative path inside projectRoot.
    }
  }
  return result;
}

/** Checks active runs on the node via `readRunAdmissions` and `liveRunScopes`, failing closed on unreadable state. */
export async function inspectNodeActiveRuns(input: {
  stateRoot: string;
  profileFile?: string;
  cgroupRoot?: string;
  ownCgroup?: string | null;
}): Promise<{ status: 'ok'; count: number } | { status: 'unavailable'; reason: string }> {
  let admissionRoot = input.stateRoot;
  let slice: string | undefined;
  try {
    const runPolicy = await readNodeRunPolicy(input.profileFile);
    if (runPolicy) {
      admissionRoot = runPolicy.policy.admissionRoot ?? runPolicy.stateRoot;
      slice = runPolicy.policy.placement?.slice;
    }
  } catch {
    return { status: 'unavailable', reason: 'run-policy-unreadable' };
  }
  try {
    const registry = await readRunAdmissions(admissionRoot);
    let living = 0;
    for (const entry of registry.admissions) {
      if (await admissionProcessIsHeld(entry, {})) living += 1;
    }
    const scopes =
      slice === undefined
        ? []
        : await liveRunScopes({
            slice,
            own: input.ownCgroup === undefined ? ownCgroup() : input.ownCgroup,
            ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
          });
    return { status: 'ok', count: Math.max(living, scopes.length) };
  } catch {
    return { status: 'unavailable', reason: 'run-admissions-unreadable' };
  }
}

export type NodeActiveRunsResult =
  | { status: 'ok'; count: number }
  | { status: 'unavailable'; reason: string };

export type StandSourceScanResult =
  | { status: 'measured'; lastSourceChangeMs: number; sourceFileCount: number }
  | { status: 'unavailable'; reason: string };

function lstatSyncOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Canonical cache key for a stand's source tree scan. */
export function standSourceScanKey(stand: NodeDevStandDeclaration): string {
  const extraIgnored = normalizeRelativeSet([
    ...stand.recoverablePaths,
    ...(stand.activity?.ignoredPaths ?? []),
  ]);
  return `${stand.projectRoot}\0${[...extraIgnored].sort().join('\0')}`;
}

/** Walks a stand's source tree in synchronous slices so resident reads stay fast and responsive. */
export async function scanStandSources(
  stand: NodeDevStandDeclaration,
): Promise<StandSourceScanResult> {
  let rootStat: Stats | null;
  try {
    rootStat = lstatSyncOrNull(stand.projectRoot);
  } catch {
    return { status: 'unavailable', reason: 'project-root-unavailable' };
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { status: 'unavailable', reason: 'project-root-unavailable' };
  }
  const extraIgnored = normalizeRelativeSet([
    ...stand.recoverablePaths,
    ...(stand.activity?.ignoredPaths ?? []),
  ]);
  let observedEntries = 0;
  let sourceFileCount = 0;
  let lastSourceChangeMs = 0;
  const queue: Array<{ absolute: string; relative: string; depth: number }> = [
    { absolute: stand.projectRoot, relative: '', depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current) break;
    if (current.depth > MAX_WALK_DEPTH) {
      return { status: 'unavailable', reason: 'source-walk-depth-exceeded' };
    }
    let names: string[];
    try {
      names = readdirSync(current.absolute);
    } catch {
      return { status: 'unavailable', reason: 'source-directory-unreadable' };
    }
    for (const name of names) {
      observedEntries += 1;
      if (observedEntries > MAX_WALK_ENTRIES) {
        return { status: 'unavailable', reason: 'source-walk-limit-exceeded' };
      }
      const rel = current.relative ? `${current.relative}/${name}` : name;
      if (isIgnoredEntry(name, rel, extraIgnored)) continue;
      const full = path.join(current.absolute, name);
      let entryStat: Stats | null;
      try {
        entryStat = lstatSyncOrNull(full);
      } catch {
        return { status: 'unavailable', reason: 'source-entry-unreadable' };
      }
      if (!entryStat || entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        queue.push({ absolute: full, relative: rel, depth: current.depth + 1 });
      } else if (entryStat.isFile()) {
        sourceFileCount += 1;
        const modifiedMs = Math.trunc(entryStat.mtimeMs);
        if (modifiedMs > lastSourceChangeMs) lastSourceChangeMs = modifiedMs;
      }
      if (observedEntries % SOURCE_ENTRIES_PER_TURN === 0) await nextTurn();
    }
  }
  if (sourceFileCount === 0) {
    return { status: 'unavailable', reason: 'no-source-files-observed' };
  }
  return { status: 'measured', lastSourceChangeMs, sourceFileCount };
}

/** Measures fail-closed activity for a stand from active node runs and bounded source walk. */
export async function measureStandActivity(input: {
  stand: NodeDevStandDeclaration;
  stateRoot: string;
  profileFile?: string;
  cgroupRoot?: string;
  ownCgroup?: string | null;
  activeRuns?: NodeActiveRunsResult;
  sourceScan?: StandSourceScanResult;
}): Promise<DevStandActivityObservation> {
  const runs = input.activeRuns ?? (await inspectNodeActiveRuns(input));
  if (runs.status === 'unavailable') {
    return {
      status: 'unavailable',
      lastSourceChangeAt: null,
      sourceFileCount: null,
      activeRuns: null,
      reason: runs.reason,
    };
  }
  const source = input.sourceScan ?? (await scanStandSources(input.stand));
  if (source.status === 'unavailable') {
    return {
      status: 'unavailable',
      lastSourceChangeAt: null,
      sourceFileCount: null,
      activeRuns: runs.count,
      reason: source.reason,
    };
  }
  return {
    status: 'measured',
    lastSourceChangeAt: new Date(source.lastSourceChangeMs).toISOString(),
    sourceFileCount: source.sourceFileCount,
    activeRuns: runs.count,
    reason: null,
  };
}

/**
 * Computes the stand's live state (`hot` | `idle` | `cold` | `pinned` | `unknown`) and `since`.
 * Any missing/unreadable activity or unknown role forces `'unknown'`, blocking auto-park.
 * `'cold'` is returned only when every declared role is confirmed stopped AND no recoverable path exists.
 */
export function computeDevStandState(input: {
  stand: NodeDevStandDeclaration;
  stored: DevStandStoredState | undefined;
  roles: readonly DevStandRoleObservation[];
  recoverableExistingCount: number | null;
  activity: DevStandActivityObservation;
  defaultIdleAfterSeconds: number;
  now: Date;
}): { state: DevStandState; since: string } {
  const nowMs = input.now.getTime();
  const nowIso = input.now.toISOString();
  const pin = input.stored?.pin ?? null;
  if (pin && Date.parse(pin.until) > nowMs) {
    return { state: 'pinned', since: pin.setAt };
  }
  if (input.roles.some((role) => role.status === 'unknown')) {
    return { state: 'unknown', since: input.stored?.since ?? nowIso };
  }
  if (input.recoverableExistingCount === null) {
    return { state: 'unknown', since: input.stored?.since ?? nowIso };
  }
  const allRolesStopped = input.roles.every((role) => role.status === 'stopped');
  if (allRolesStopped && input.recoverableExistingCount === 0) {
    return {
      state: 'cold',
      since: input.stored?.lastPark?.at ?? input.stored?.since ?? nowIso,
    };
  }
  if (
    input.activity.status !== 'measured' ||
    input.activity.lastSourceChangeAt === null
  ) {
    return { state: 'unknown', since: input.stored?.since ?? nowIso };
  }
  if ((input.activity.activeRuns ?? 0) > 0) {
    return { state: 'hot', since: nowIso };
  }
  const lastSourceMs = Date.parse(input.activity.lastSourceChangeAt);
  const lastWakeMs = input.stored?.lastWake ? Date.parse(input.stored.lastWake.at) : 0;
  const extendedMs = input.stored?.extendedUntil
    ? Date.parse(input.stored.extendedUntil)
    : 0;
  if (extendedMs > nowMs) {
    return { state: 'hot', since: input.stored?.since ?? nowIso };
  }
  const lastActiveMs = Math.max(lastSourceMs, lastWakeMs);
  const idleAfterMs =
    (input.stand.activity?.idleAfterSeconds ?? input.defaultIdleAfterSeconds) * 1_000;
  if (nowMs - lastActiveMs < idleAfterMs) {
    return {
      state: 'hot',
      since: new Date(lastActiveMs).toISOString(),
    };
  }
  return {
    state: 'idle',
    since: new Date(lastActiveMs + idleAfterMs).toISOString(),
  };
}
