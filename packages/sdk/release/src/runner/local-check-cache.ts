import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, readlink, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { runFolder } from '../../../src/devkit-folders.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  darwinProcessUse,
  loadDarwinProcessTable,
  type ProcessUse,
} from '../system/darwin-process-use.ts';
import {
  KernelFileLockTimeoutError,
  kernelFileLockIsAvailable,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';

/**
 * How long a local-check state root stays after its last use. The age is the policy the node
 * kept before the owner had one: three days from the last write or read, never a count.
 */
export const LOCAL_CHECK_CACHE_MAX_AGE_MS = 72 * 3_600_000;
const NS_PER_MS = 1_000_000n;
const NS_PER_SECOND = 1_000_000_000n;
const MAX_AGE_NS = BigInt(LOCAL_CHECK_CACHE_MAX_AGE_MS) * NS_PER_MS;
/** How long a check waits for a removal holding its project's lock: the removal holds it for one rename. */
const LOCAL_CHECK_LOCK_WAIT_MS = 60_000;
const LOCKS_DIRECTORY = '.locks';
const REMOVING_PREFIX = '.removing-';
const PROJECT_ENTRY = /^[a-z0-9-]+$/;

/** Where local checks of this user keep their state, one directory per project. */
export function localCheckCacheRoot(): string {
  return path.join(runFolder('cache', Bun.env), 'local-check');
}

/** The lock a check of the project holds shared for as long as it uses its state root. */
export function localCheckLockFile(stateRoot: string): string {
  return path.join(
    path.dirname(stateRoot),
    LOCKS_DIRECTORY,
    `${path.basename(stateRoot)}.lock`,
  );
}

/**
 * Runs a local check while its state root is in use. Checks of one project share the lock; a
 * removal takes it exclusively, so it never renames a root a check is reading, and a check that
 * starts during the removal's rename waits for it and then finds a fresh root.
 */
export function holdLocalCheckState<T>(
  stateRoot: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withKernelFileLock(
    localCheckLockFile(stateRoot),
    action,
    signal,
    LOCAL_CHECK_LOCK_WAIT_MS,
    { mode: 'shared' },
  );
}

const IdentitySchema = z.strictObject({ dev: z.number(), ino: z.number() });
type Identity = z.infer<typeof IdentitySchema>;

const EntryRefusalSchema = z.enum([
  'symlink',
  'not-a-directory',
  'unrecognized-name',
  'unreadable',
  'occupied',
  'live',
  'liveness-unmeasurable',
]);

const PlanEntrySchema = z.strictObject({
  name: z.string().min(1),
  /** `interrupted-removal`: a root an earlier apply renamed away and did not finish deleting. */
  kind: z.enum(['project', 'interrupted-removal']),
  identity: IdentitySchema,
  /** The last use to the nanosecond the filesystem keeps: an apply compares it exactly. */
  lastUsedAt: UtcInstantSchema.nullable(),
  bytes: z.number().int().nonnegative(),
  verdict: z.enum(['expired', 'fresh', 'refused']),
  reason: EntryRefusalSchema.nullable(),
});
type LocalCheckCachePlanEntry = z.infer<typeof PlanEntrySchema>;

const PlanBodySchema = z.strictObject({
  schema: z.literal('local-check-cache-plan/v1'),
  root: z.string().min(1),
  rootIdentity: IdentitySchema.nullable(),
  plannedAt: UtcInstantSchema,
  maxAgeMs: z.literal(LOCAL_CHECK_CACHE_MAX_AGE_MS),
  entries: z.array(PlanEntrySchema),
});
export const LocalCheckCachePlanSchema = PlanBodySchema.extend({
  /** The digest of everything else in the plan: an apply refuses a plan that changed. */
  planId: Sha256HexSchema,
});
export type LocalCheckCachePlan = z.infer<typeof LocalCheckCachePlanSchema>;

const ApplyRefusalSchema = z.enum([
  ...EntryRefusalSchema.options,
  'identity-changed',
  'changed-after-plan',
]);

export const LocalCheckCacheReceiptSchema = z.strictObject({
  schema: z.literal('local-check-cache-receipt/v1'),
  planId: z.string(),
  root: z.string(),
  appliedAt: UtcInstantSchema,
  entries: z.array(
    z.strictObject({
      name: z.string(),
      outcome: z.enum(['removed', 'kept', 'refused', 'gone']),
      reason: ApplyRefusalSchema.nullable(),
      bytes: z.number().int().nonnegative(),
    }),
  ),
  removedBytes: z.number().int().nonnegative(),
});
export type LocalCheckCacheReceipt = z.infer<typeof LocalCheckCacheReceiptSchema>;

/** A plan nobody may apply: altered, for another root, or the root itself changed. */
export class LocalCheckCachePlanRefused extends Error {
  constructor(readonly reason: string) {
    super(`local-check-cache-plan-refused: ${reason}`);
    this.name = 'LocalCheckCachePlanRefused';
  }
}

type ReadProcessUse = () => Promise<readonly ProcessUse[] | null>;

/** What a plan or an apply reads from the host; a test answers in its place. */
interface LocalCheckCacheProbes {
  root?: string;
  now?: () => number;
  /** What each other process works in or holds open; `null` where the host cannot say. */
  processPaths?: ReadProcessUse;
}

function identityOf(stats: Stats): Identity {
  return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * An instant written to the nanosecond, `2026-09-21T14:13:20.123456789Z`. A millisecond instant
 * would round a use down, and an apply would read the unchanged tree as used after the plan.
 */
function instantOfNs(ns: bigint): string {
  const seconds = new Date(Number((ns / NS_PER_SECOND) * 1000n))
    .toISOString()
    .slice(0, 19);
  return `${seconds}.${(ns % NS_PER_SECOND).toString().padStart(9, '0')}Z`;
}

/** The nanoseconds of a UTC instant, whatever precision it was written with. */
function nsOfInstant(instant: string): bigint {
  const match = /^(.+?)(?:\.(\d+))?Z$/.exec(instant);
  if (!match?.[1]) throw new Error(`not a UTC instant: ${instant}`);
  const fraction = (match[2] ?? '').slice(0, 9).padEnd(9, '0');
  return BigInt(Date.parse(`${match[1]}Z`)) * NS_PER_MS + BigInt(fraction);
}

/** Whether a use at `lastUsedNs` is older than the policy at `now`, a millisecond clock. */
function expiredAt(now: number, lastUsedNs: bigint): boolean {
  return BigInt(now) * NS_PER_MS - lastUsedNs >= MAX_AGE_NS;
}

/**
 * When the tree was last used, and what it takes. A file counts its last read and its last
 * write; a directory and a link only their last change, because listing a directory updates its
 * access time — under `relatime`, once the old time is a day old — so the walk that measures the
 * age would otherwise reset it, and every plan would find its own trace at apply. The tree is
 * read with `lstat` and never followed: a link out of it is measured as a link.
 */
async function measureTree(root: string): Promise<{ lastUsedNs: bigint; bytes: number }> {
  let lastUsedNs = 0n;
  let bytes = 0;
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const stats = await lstat(next, { bigint: true });
    bytes += Number(stats.blocks) * 512;
    lastUsedNs = latest(lastUsedNs, stats.mtimeNs, stats.isFile() ? stats.atimeNs : 0n);
    if (stats.isDirectory())
      for (const name of await readdir(next)) pending.push(path.join(next, name));
  }
  return { lastUsedNs, bytes };
}

/** The latest of several nanosecond instants; `Math.max` takes no bigint. */
function latest(...instants: bigint[]): bigint {
  let found = 0n;
  for (const instant of instants) if (instant > found) found = instant;
  return found;
}

/**
 * The project's lock: whether its file is there, and the last time a check took it. Every check writes
 * its trace into the file, so an empty one was made by an apply that removed nothing: that is not a use.
 */
async function readLockTrace(
  stateRoot: string,
): Promise<{ exists: boolean; lastUsedNs: bigint }> {
  try {
    const stats = await lstat(localCheckLockFile(stateRoot), { bigint: true });
    return { exists: true, lastUsedNs: stats.size > 0n ? stats.mtimeNs : 0n };
  } catch (error) {
    if (isMissing(error)) return { exists: false, lastUsedNs: 0n };
    throw error;
  }
}

/**
 * The working directory and the open files of every other process, from procfs. A process that
 * exits during the read has none; one whose entries this user may not read makes the whole answer
 * unknown, because the process it hides may be the one using the root.
 */
async function procfsProcessUse(): Promise<ProcessUse[] | null> {
  const processes: ProcessUse[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    const home = path.join('/proc', entry);
    try {
      const paths = [await readlink(path.join(home, 'cwd'))];
      for (const fd of await readdir(path.join(home, 'fd')))
        paths.push(await readlink(path.join(home, 'fd', fd)).catch(gone));
      processes.push({ paths });
    } catch (error) {
      if (isMissing(error) || errnoCodeOf(error) === 'ESRCH') continue;
      if (errnoCodeOf(error) === 'EACCES' || errnoCodeOf(error) === 'EPERM') return null;
      throw error;
    }
  }
  return processes;
}

/** A descriptor closed between listing and reading names nothing. */
function gone(error: unknown): string {
  if (isMissing(error)) return '';
  throw error;
}

/** What the other processes of this host use; `null` on a system whose processes DevKit cannot read. */
async function hostProcessUse(): Promise<readonly ProcessUse[] | null> {
  if (process.platform === 'linux') return procfsProcessUse();
  const table = await loadDarwinProcessTable();
  const account = process.getuid?.();
  if (table === null || account === undefined) return null;
  return darwinProcessUse(table, { pid: process.pid, account });
}

async function liveness(
  target: string,
  processUse: ReadProcessUse,
): Promise<'idle' | 'live' | 'liveness-unmeasurable'> {
  const processes = await processUse();
  if (processes === null) return 'liveness-unmeasurable';
  /* The system names a file by its real path, and the root may be reached through a link. */
  const spellings = [target, await realpath(target)];
  const inside = (candidate: string) =>
    spellings.some(
      (spelling) =>
        candidate === spelling || candidate.startsWith(`${spelling}${path.sep}`),
    );
  const uses = (use: ProcessUse) =>
    'paths' in use
      ? use.paths.some(inside)
      : spellings.some((spelling) => use.command.includes(spelling));
  return processes.some(uses) ? 'live' : 'idle';
}

async function planEntry(
  root: string,
  name: string,
  now: number,
  processUse: ReadProcessUse,
): Promise<LocalCheckCachePlanEntry> {
  const target = path.join(root, name);
  const stats = await lstat(target);
  const kind: LocalCheckCachePlanEntry['kind'] = name.startsWith(REMOVING_PREFIX)
    ? 'interrupted-removal'
    : 'project';
  const base = { name, kind, identity: identityOf(stats), lastUsedAt: null, bytes: 0 };
  const refuse = (
    reason: z.infer<typeof EntryRefusalSchema>,
  ): LocalCheckCachePlanEntry => ({ ...base, verdict: 'refused', reason });
  if (stats.isSymbolicLink()) return refuse('symlink');
  if (!stats.isDirectory()) return refuse('not-a-directory');
  if (kind === 'project' && !PROJECT_ENTRY.test(name)) return refuse('unrecognized-name');
  let measured: { lastUsedNs: bigint; bytes: number };
  try {
    measured = await measureTree(target);
  } catch (error) {
    if (errnoCodeOf(error) === 'EACCES' || errnoCodeOf(error) === 'EPERM')
      return refuse('unreadable');
    throw error;
  }
  const lock =
    kind === 'project' ? await readLockTrace(target) : { exists: false, lastUsedNs: 0n };
  const lastUsedNs = latest(measured.lastUsedNs, lock.lastUsedNs);
  const measuredEntry = {
    ...base,
    lastUsedAt: instantOfNs(lastUsedNs),
    bytes: measured.bytes,
  };
  /* A lock nobody created is held by nobody; probing it would create it, and the plan writes nothing. */
  if (lock.exists && !(await kernelFileLockIsAvailable(localCheckLockFile(target))))
    return { ...measuredEntry, verdict: 'refused', reason: 'occupied' };
  const live = await liveness(target, processUse);
  if (live !== 'idle') return { ...measuredEntry, verdict: 'refused', reason: live };
  const expired = kind === 'interrupted-removal' || expiredAt(now, lastUsedNs);
  return { ...measuredEntry, verdict: expired ? 'expired' : 'fresh', reason: null };
}

/**
 * What a removal would do, changing nothing. The root is the owner's own: the plan takes no path,
 * and an apply refuses a plan for any other root. Every directory under it is a project's state
 * root or a removal an earlier apply did not finish; anything else is named and never removed.
 */
export async function planLocalCheckCacheRetention(
  probes: LocalCheckCacheProbes = {},
): Promise<LocalCheckCachePlan> {
  const root = probes.root ?? localCheckCacheRoot();
  const now = (probes.now ?? Date.now)();
  /* One reading for the whole plan: it advises, and every removal reads the processes again. */
  const read = probes.processPaths ?? hostProcessUse;
  let reading: ReturnType<ReadProcessUse> | undefined;
  const processUse = () => {
    reading ??= read();
    return reading;
  };
  let rootStats: Stats | null = null;
  try {
    rootStats = await lstat(root);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (rootStats && !rootStats.isDirectory())
    throw new LocalCheckCachePlanRefused(`the root is not a directory: ${root}`);
  const entries: LocalCheckCachePlanEntry[] = [];
  if (rootStats)
    for (const name of (await readdir(root)).sort()) {
      if (name === LOCKS_DIRECTORY) continue;
      entries.push(await planEntry(root, name, now, processUse));
    }
  const body: z.infer<typeof PlanBodySchema> = {
    schema: 'local-check-cache-plan/v1',
    root,
    rootIdentity: rootStats ? identityOf(rootStats) : null,
    plannedAt: new Date(now).toISOString(),
    maxAgeMs: LOCAL_CHECK_CACHE_MAX_AGE_MS,
    entries,
  };
  return LocalCheckCachePlanSchema.parse({ ...body, planId: canonicalDigest(body) });
}

type ApplyEntry = LocalCheckCacheReceipt['entries'][number];

/**
 * Removes what the plan found expired, judged again under the project's lock: the same
 * directory, not used since the plan, still old, no process inside. The root is renamed away
 * under the lock and deleted after it, so a check never waits for the bytes to go.
 */
async function applyEntry(
  root: string,
  entry: LocalCheckCachePlanEntry,
  now: number,
  processUse: ReadProcessUse,
): Promise<ApplyEntry> {
  const target = path.join(root, entry.name);
  const result = (
    outcome: ApplyEntry['outcome'],
    reason: ApplyEntry['reason'] = null,
  ): ApplyEntry => ({
    name: entry.name,
    outcome,
    reason,
    bytes: outcome === 'removed' ? entry.bytes : 0,
  });
  if (entry.verdict !== 'expired') return result('kept', entry.reason);
  const judge = async (): Promise<ApplyEntry | string> => {
    let stats: Stats;
    try {
      stats = await lstat(target);
    } catch (error) {
      if (isMissing(error)) return result('gone');
      throw error;
    }
    if (!stats.isDirectory() || !sameIdentity(identityOf(stats), entry.identity))
      return result('refused', 'identity-changed');
    if (entry.kind === 'project') {
      const measured = await measureTree(target);
      const lock = await readLockTrace(target);
      const lastUsedNs = latest(measured.lastUsedNs, lock.lastUsedNs);
      const planned = entry.lastUsedAt === null ? 0n : nsOfInstant(entry.lastUsedAt);
      if (lastUsedNs > planned || !expiredAt(now, lastUsedNs))
        return result('refused', 'changed-after-plan');
    }
    const live = await liveness(target, processUse);
    if (live !== 'idle') return result('refused', live);
    if (entry.kind === 'interrupted-removal') return target;
    const removing = path.join(root, `${REMOVING_PREFIX}${entry.name}-${randomUUID()}`);
    await rename(target, removing);
    return removing;
  };
  let judged: ApplyEntry | string;
  try {
    judged =
      entry.kind === 'project'
        ? await withKernelFileLock(localCheckLockFile(target), judge, undefined, 0, {
            trace: false,
          })
        : await judge();
  } catch (error) {
    if (error instanceof KernelFileLockTimeoutError) return result('refused', 'occupied');
    throw error;
  }
  if (typeof judged !== 'string') return judged;
  await rm(judged, { recursive: true, force: true });
  return result('removed');
}

/** Applies an unchanged plan of this owner's root and returns its receipt. */
export async function applyLocalCheckCacheRetention(
  plan: unknown,
  probes: LocalCheckCacheProbes = {},
): Promise<LocalCheckCacheReceipt> {
  const parsed = LocalCheckCachePlanSchema.safeParse(plan);
  if (!parsed.success)
    throw new LocalCheckCachePlanRefused('the plan is not a plan of this version');
  const { planId, ...body } = parsed.data;
  if (canonicalDigest(body) !== planId)
    throw new LocalCheckCachePlanRefused('the plan was changed after it was made');
  const root = probes.root ?? localCheckCacheRoot();
  if (body.root !== root)
    throw new LocalCheckCachePlanRefused(`the plan is for another root: ${body.root}`);
  let rootStats: Stats | null = null;
  try {
    rootStats = await lstat(root);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (
    (rootStats === null) !== (body.rootIdentity === null) ||
    (rootStats &&
      body.rootIdentity &&
      (!rootStats.isDirectory() ||
        !sameIdentity(identityOf(rootStats), body.rootIdentity)))
  )
    throw new LocalCheckCachePlanRefused('the root changed after the plan');
  const now = (probes.now ?? Date.now)();
  const processUse = probes.processPaths ?? hostProcessUse;
  const entries: ApplyEntry[] = [];
  for (const entry of body.entries)
    entries.push(await applyEntry(root, entry, now, processUse));
  return LocalCheckCacheReceiptSchema.parse({
    schema: 'local-check-cache-receipt/v1',
    planId,
    root,
    appliedAt: new Date(now).toISOString(),
    entries,
    removedBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
  });
}
