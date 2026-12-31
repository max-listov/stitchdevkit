import {
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { admissionProcessIsHeld } from '../../run/admission-process.ts';
import { readRunAdmissions } from '../../run/admission-registry.ts';
import { sliceCgroupPath } from '../../run/envelope.ts';
import { liveRunScopes } from '../../run/scope-census.ts';
import { canonicalRepositoryPath } from '../../system/canonical-repository-path.ts';
import { ownCgroup } from '../../system/cgroup-memory.ts';
import { readNodeRunPolicy } from '../run-policy.ts';
import {
  activePinOf,
  type DevStandActivityObservation,
  type DevStandRoleObservation,
  type DevStandState,
  type DevStandStoredState,
  type NodeDevStandDeclaration,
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
  /** Where processes are read (`/proc`); a test names its own. */
  procRoot?: string;
}): Promise<NodeActiveRunsResult> {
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
    const procRoot = input.procRoot ?? '/proc';
    const admitted: NodeActiveRun[] = [];
    for (const entry of registry.admissions) {
      if (!(await admissionProcessIsHeld(entry, {}))) continue;
      admitted.push({
        startedAt: entry.admittedAt,
        cwd: await processDirectory(procRoot, entry.pid),
      });
    }
    const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
    const scopeNames =
      slice === undefined
        ? []
        : await liveRunScopes({
            slice,
            own: input.ownCgroup === undefined ? ownCgroup() : input.ownCgroup,
            cgroupRoot,
          });
    const scopes: NodeActiveRun[] = [];
    for (const name of scopeNames) {
      const leader = await scopeLeader(
        path.join(cgroupRoot, sliceCgroupPath(slice ?? ''), name),
      );
      scopes.push({
        startedAt: null,
        cwd: leader === null ? null : await processDirectory(procRoot, leader),
      });
    }
    return { status: 'ok', ...countRuns(admitted, scopes), admitted, scopes };
  } catch {
    return { status: 'unavailable', reason: 'run-admissions-unreadable' };
  }
}

/** One live run: when it was admitted (null for a scope nobody admitted) and the directory it runs in. */
interface NodeActiveRun {
  readonly startedAt: string | null;
  /** The run's working directory, resolved; null when the node cannot read it. */
  readonly cwd: string | null;
}

/**
 * The node's live runs, counted, and when the earliest of them was admitted (null when one is
 * unrecorded). `admitted` and `scopes` are the runs themselves, so a stand counts only its own.
 */
type NodeActiveRunsResult =
  | {
      status: 'ok';
      count: number;
      earliestStartedAt: string | null;
      admitted: readonly NodeActiveRun[];
      scopes: readonly NodeActiveRun[];
    }
  | { status: 'unavailable'; reason: string };

/**
 * How many runs there are and since when. A run holds an admission, a scope in the run slice, or
 * both, so the count is the larger of the two; a live scope beyond the admissions is a run whose
 * start nobody recorded, and then no start is claimed.
 */
function countRuns(
  admitted: readonly NodeActiveRun[],
  scopes: readonly NodeActiveRun[],
): { count: number; earliestStartedAt: string | null } {
  let earliestMs: number | null = null;
  for (const run of admitted) {
    const ms = run.startedAt === null ? null : Date.parse(run.startedAt);
    if (ms !== null && (earliestMs === null || ms < earliestMs)) earliestMs = ms;
  }
  const startKnown = scopes.length <= admitted.length;
  return {
    count: Math.max(admitted.length, scopes.length),
    earliestStartedAt:
      startKnown && earliestMs !== null ? new Date(earliestMs).toISOString() : null,
  };
}

function processDirectory(procRoot: string, pid: number): string | null {
  try {
    return readlinkSync(path.join(procRoot, String(pid), 'cwd'));
  } catch {
    // tolerates: a process that ended, or one this account may not read, cannot be placed in a stand.
    return null;
  }
}

function scopeLeader(cgroup: string): number | null {
  let procs = '';
  try {
    procs = readFileSync(path.join(cgroup, 'cgroup.procs'), 'utf8');
  } catch {
    // tolerates: a scope that emptied between the census and this read has no process to place.
  }
  const first = Number.parseInt(procs.split('\n')[0] ?? '', 10);
  return Number.isInteger(first) && first > 0 ? first : null;
}

/**
 * Whether a run belongs to the stand: its directory is the stand's root or under it. A run whose
 * directory the node cannot read is the stand's only when `unknown` says so.
 */
function runsInStand(root: string, cwd: string | null, unknown: boolean): boolean {
  if (cwd === null) return unknown;
  return cwd === root || cwd.startsWith(`${root}/`);
}

/**
 * The runs of the node that run inside the stand's tree, counted like the node's. A run elsewhere
 * on the node is not the stand's activity: it neither keeps the stand hot, dates its `since`, nor
 * holds its park. Reading activity leaves a run of unknown directory out (`unknown: false`);
 * parking, which deletes files, counts it in (`unknown: true`).
 */
export async function standRuns(
  stand: Pick<NodeDevStandDeclaration, 'projectRoot'>,
  runs: Extract<NodeActiveRunsResult, { status: 'ok' }>,
  unknown: boolean,
): Promise<{ count: number; earliestStartedAt: string | null }> {
  if (runs.admitted.length === 0 && runs.scopes.length === 0) {
    return { count: 0, earliestStartedAt: null };
  }
  let root: string;
  try {
    root = realpathSync(stand.projectRoot);
  } catch {
    // tolerates: a root that no longer resolves is compared as declared.
    root = stand.projectRoot;
  }
  return countRuns(
    runs.admitted.filter((run) => runsInStand(root, run.cwd, unknown)),
    runs.scopes.filter((run) => runsInStand(root, run.cwd, unknown)),
  );
}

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
    let entries: Dirent[];
    try {
      entries = readdirSync(current.absolute, { withFileTypes: true });
    } catch {
      return { status: 'unavailable', reason: 'source-directory-unreadable' };
    }
    for (const entry of entries) {
      const name = entry.name;
      observedEntries += 1;
      if (observedEntries > MAX_WALK_ENTRIES) {
        return { status: 'unavailable', reason: 'source-walk-limit-exceeded' };
      }
      const rel = current.relative ? `${current.relative}/${name}` : name;
      if (isIgnoredEntry(name, rel, extraIgnored)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.absolute, name);
      if (entry.isDirectory()) {
        queue.push({ absolute: full, relative: rel, depth: current.depth + 1 });
      } else if (
        entry.isFile() ||
        (!entry.isBlockDevice() &&
          !entry.isCharacterDevice() &&
          !entry.isFIFO() &&
          !entry.isSocket())
      ) {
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
      }
      if (observedEntries % SOURCE_ENTRIES_PER_TURN === 0) await nextTurn();
    }
  }
  if (sourceFileCount === 0) {
    return { status: 'unavailable', reason: 'no-source-files-observed' };
  }
  /*
   * A checkout runs nothing a park could see, so putting its dependencies back is its activity: an
   * install into a project nobody edited is work started there, not a leftover to remove at once.
   */
  if (stand.roles.length === 0) {
    for (const recoverable of stand.recoverablePaths) {
      let recoverableStat: Stats | null;
      try {
        recoverableStat = lstatSyncOrNull(path.join(stand.projectRoot, recoverable));
      } catch {
        return { status: 'unavailable', reason: 'source-entry-unreadable' };
      }
      if (!recoverableStat?.isDirectory()) continue;
      lastSourceChangeMs = Math.max(
        lastSourceChangeMs,
        Math.trunc(recoverableStat.mtimeMs),
      );
    }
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
  const nodeRuns = input.activeRuns ?? (await inspectNodeActiveRuns(input));
  if (nodeRuns.status === 'unavailable') {
    return {
      status: 'unavailable',
      lastSourceChangeAt: null,
      sourceFileCount: null,
      activeRuns: null,
      activeRunsSince: null,
      reason: nodeRuns.reason,
    };
  }
  const runs = await standRuns(input.stand, nodeRuns, false);
  const source = input.sourceScan ?? (await scanStandSources(input.stand));
  if (source.status === 'unavailable') {
    return {
      status: 'unavailable',
      lastSourceChangeAt: null,
      sourceFileCount: null,
      activeRuns: runs.count,
      activeRunsSince: runs.earliestStartedAt,
      reason: source.reason,
    };
  }
  return {
    status: 'measured',
    lastSourceChangeAt: new Date(source.lastSourceChangeMs).toISOString(),
    sourceFileCount: source.sourceFileCount,
    activeRuns: runs.count,
    activeRunsSince: runs.earliestStartedAt,
    reason: null,
  };
}

/**
 * When a stand held hot by node runs became hot: the earliest moment it was already hot — a run's
 * admission, a source change still inside the idle window, a stored hot `since` while extended.
 * A scope can outlive its admission. Without a recorded start or a known hot interval,
 * the start is unknown on every read.
 */
function hotWithRunsSince(
  input: {
    stand: NodeDevStandDeclaration;
    stored: DevStandStoredState | undefined;
    activity: DevStandActivityObservation;
    defaultIdleAfterSeconds: number;
    now: Date;
  },
  lastSourceMs: number,
): string | null {
  const nowMs = input.now.getTime();
  const idleAfterMs =
    (input.stand.activity?.idleAfterSeconds ?? input.defaultIdleAfterSeconds) * 1_000;
  const starts: number[] = [];
  if (input.activity.activeRunsSince !== null)
    starts.push(Date.parse(input.activity.activeRunsSince));
  const lastWakeMs = input.stored?.lastWake ? Date.parse(input.stored.lastWake.at) : 0;
  const lastActiveMs = Math.max(lastSourceMs, lastWakeMs);
  if (nowMs - lastActiveMs < idleAfterMs) starts.push(lastActiveMs);
  if (starts.length > 0) return new Date(Math.min(...starts)).toISOString();
  return input.stored?.state === 'hot' ? input.stored.since : null;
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
}):
  | { state: 'hot'; since: string | null }
  | { state: Exclude<DevStandState, 'hot'>; since: string } {
  const nowMs = input.now.getTime();
  const nowIso = input.now.toISOString();
  const pin = activePinOf(input.stored, nowMs);
  if (pin !== null) {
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
  const lastSourceMs = Date.parse(input.activity.lastSourceChangeAt);
  if ((input.activity.activeRuns ?? 0) > 0) {
    return { state: 'hot', since: hotWithRunsSince(input, lastSourceMs) };
  }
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
