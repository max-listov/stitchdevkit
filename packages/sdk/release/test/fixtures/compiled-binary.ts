import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  utimes,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { buildOnceUnderHold, publishByRename } from '../../../src/process-hold.ts';
import { NODE_MULTICALL_COMPILER } from '../../src/host-apps/install.ts';
import { sourceDigest } from './source-digest.ts';

/**
 * One compile per distinct entrypoint per run, instead of one per install.
 *
 * `installHostApps` compiles nine standalone binaries, sequentially, every time
 * it runs — and the suite runs it seven times. Measured: sixty-three
 * `bun build --compile` invocations, roughly six gigabytes written and thrown
 * away, and most of the hundred-odd seconds of system time the suite spends.
 * The bytes are identical every time; only the destination differs.
 *
 * So the compile is cached and the copy is not. This is not a stub: the binary
 * a test runs is a real standalone binary produced by `bun build --compile`
 * from these exact sources. What the cache removes is the repetition, which
 * proves nothing.
 *
 * The cache lives under the run's own temporary root rather than at a fixed
 * path, and that is not tidiness — it is two defects at once. A fixed `/tmp`
 * directory belongs to whoever created it first, so a cache written by one user
 * is unwritable by the next: the release gates run unprivileged and failed with
 * `EACCES` on a directory a privileged run had left behind. And a directory
 * outside the run is a directory nothing sweeps, so 819MB of binaries stayed on
 * the machine after the suite finished.
 *
 * Under `os.tmpdir()` every worker of one run shares it — that is where the
 * saving lives, sixty-three compiles down to nine — and the run writes under a
 * gigabyte instead of about six, which matters on a node that measures a run
 * against a scratch budget.
 *
 * The name carries a digest of the sources rather than a timestamp. A fresh
 * temporary root is only fresh under the gates, which isolate `TMPDIR`; a plain
 * `bun test` gets the machine's `/tmp` and keeps the cache between runs, so
 * without content in the key an edited entrypoint would be tested through
 * yesterday's binary and nothing would say so.
 */
/*
 * The user is in the name as well as the root. Under the gates the temporary
 * root is already the run's own, but a developer running `bun test` directly
 * gets the machine's `/tmp` — and two users sharing one directory there is the
 * `EACCES` this moved away from, in a place nobody would look for it.
 */
const CACHE_ROOT = path.join(
  os.tmpdir(),
  `devkit-compiled-binaries-${process.getuid?.() ?? 'shared'}`,
);

async function compile(entrypoint: string, destination: string): Promise<void> {
  const { exitCode, stderr } = await runProcess(
    [process.execPath, NODE_MULTICALL_COMPILER, entrypoint, destination],
    process.cwd(),
    { timeoutMs: 120_000 },
  );
  if (exitCode !== 0) throw new Error(`compilation failed: ${stderr}`);
}

/**
 * What the cache may hold before it starts costing more than it saves.
 *
 * Sixteen binaries is several full installs' worth of distinct entrypoints,
 * which is what a working session actually reaches for; the byte budget is the
 * one that matters, because each of these is about ninety-five megabytes.
 *
 * The budget bounds this directory, and this directory belongs to one user.
 * That is deliberate — a shared path is the `EACCES` above — but it means the
 * machine pays the budget once per user who runs the suite, and nothing in
 * here can evict a directory it has no permission to read. Measured: two roots,
 * each inside its own bound and behaving exactly as written, 3.0GB between them
 * on a disk at 98%. The number below is therefore a per-user bound and not a
 * machine-wide one, which is a fact about the shape rather than a defect in it.
 */
const RETAINED_BINARIES = 16;
const RETAINED_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * What one compiled binary costs, when the cache is empty and cannot say.
 *
 * The size of the build about to happen is unknowable before it happens, so the
 * reservation uses the largest entry already present — same sources, same
 * compiler, same order of magnitude — and falls back to this figure only for
 * the first write into an empty directory. One of these binaries measured
 * 94,582,912 bytes, and the constant rounds up rather than down: a reservation
 * that reserves too little is the defect it exists to prevent.
 */
const NOMINAL_BINARY_BYTES = 95 * 1024 * 1024;

/**
 * How long a build directory may exist before it is a killed run's remains.
 *
 * `cachedBuildBinary` removes its own scratch directory in a `finally`, which
 * covers a throw and covers nothing else: a worker killed by a timeout, an OOM
 * or an interrupted gate run leaves a directory holding a partial ~95MB binary,
 * and until now nothing ever looked at it again. A compile takes seconds, so
 * half an hour is far outside any live build and safely inside the lifetime of
 * an abandoned one.
 */
const SCRATCH_ABANDONED_AFTER_MS = 30 * 60 * 1000;

/**
 * How long a finished binary may go unasked-for before it is only occupying disk.
 *
 * The budget below bounds how large the cache may GROW. It says nothing about
 * how large it may REST, because the only thing that ever consulted it was the
 * write path: a cache nobody compiles into is never read, never planned over
 * and never shrinks. So a machine keeps paying the full budget for a directory
 * whose entries can no longer be hit at all — the digest key means an entry
 * belonging to an edited source tree is not stale, it is unreachable.
 *
 * Measured on this node: two roots, nine binaries between them, and eight of
 * them keyed to source trees from two days earlier. Every one was inside both
 * bounds and behaving exactly as written; 0.72GiB came back only because a
 * person looked. That is the defect — not the size, but that nothing except a
 * person was ever going to notice it.
 *
 * A day is the unit the cache actually serves: it exists to collapse repeated
 * compiles inside a working session, and the digest key exists so that edits
 * within that session get fresh binaries. An entry nobody has asked for across
 * a full day has outlived both. The trade is asymmetric and that is why the
 * window is short — being wrong costs one recompile of a few seconds, while
 * having no rule at all costs ~95MB per idle entry for as long as the machine
 * stands up.
 */
const IDLE_BINARY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Make room before compiling, not after.
 *
 * The digest key fixes staleness and deliberately survives a run — without it a
 * plain `bun test` would test an edited entrypoint through yesterday's binary.
 * What it had no answer for was growth: every edit produces a new digest, a new
 * ~95MB file, and the old one is never looked at again *and never removed*.
 * Measured on a developer machine in one working day — sixty-six files, 6.3GB,
 * a full disk, and the first thing to notice was not the developer but a shared
 * PostgreSQL, which panicked on a checkpoint, came up in recovery and answered
 * `57P03` to every unrelated project on that machine.
 *
 * A cache whose side effect can stop somebody else's database is not paying for
 * itself. So eviction happens *before* the write: the entry that would overflow
 * the disk never appears. Least recently used goes first, which is why a hit
 * touches its file — otherwise "recently used" would mean "recently compiled",
 * and the entry every run depends on would be the first one dropped.
 */
export interface CacheEntry {
  file: string;
  bytes: number;
  usedAt: number;
  /** A finished binary the cache serves, or a directory some build wrote into. */
  kind: 'binary' | 'scratch';
}

interface CacheBudget {
  retainedBinaries: number;
  retainedBytes: number;
  /**
   * What the build about to happen will add, counted before it is written.
   *
   * Zero means no build follows — the cache is being consulted on a hit, where
   * nothing is incoming and no slot is reserved for one. Without that
   * distinction a full cache would evict an entry on every hit to make room for
   * a binary that is never written.
   */
  incomingBytes: number;
  now: number;
}

/**
 * Which entries have to go before one more binary is written.
 *
 * Separated from the filesystem because the decision is the part worth pinning:
 * the bound must hold *including* the build that is about to happen, which is
 * the difference between a cache that stays under its budget and one that
 * exceeds it by exactly one file every time.
 *
 * It said that and did half of it. The count reserved a slot for the incoming
 * binary and the byte total reserved nothing, so a cache under the count and at
 * the byte budget kept everything and then wrote one more ~95MB file on top —
 * over budget by exactly one file, every time, which is the sentence above
 * describing the code it was written to prevent.
 *
 * The other half is what the accounting could not see at all. It read `*.bin`
 * and skipped the rest of the directory, so an abandoned `build-` scratch
 * holding a partial binary was never counted and never removed: an unbounded
 * leak inside a bounded cache, invisible because the filter that produced the
 * number was narrower than the directory the number claimed to describe. A
 * young scratch is a sibling worker mid-compile — counted, because those bytes
 * are on the disk, and left alone, because they are somebody's live work.
 */
export function evictionPlan(
  entries: readonly CacheEntry[],
  budget: CacheBudget,
): string[] {
  const remove: string[] = [];
  let occupied = budget.incomingBytes;

  for (const entry of entries) {
    if (entry.kind !== 'scratch') continue;
    if (budget.now - entry.usedAt > SCRATCH_ABANDONED_AFTER_MS) {
      remove.push(entry.file);
      continue;
    }
    occupied += entry.bytes;
  }

  const newestFirst = entries
    .filter((entry) => entry.kind === 'binary')
    .sort((left, right) => right.usedAt - left.usedAt);
  /* The slot the incoming binary will occupy — none, when nothing is incoming. */
  let kept = budget.incomingBytes > 0 ? 1 : 0;
  for (const entry of newestFirst) {
    /*
     * Idleness is judged before the budget, because the budget can only ever
     * say "this cache is small enough" — and a small cache of unreachable
     * entries is exactly the thing the bound was never going to catch.
     */
    if (budget.now - entry.usedAt > IDLE_BINARY_AFTER_MS) {
      remove.push(entry.file);
      continue;
    }
    if (
      kept >= budget.retainedBinaries ||
      occupied + entry.bytes > budget.retainedBytes
    ) {
      remove.push(entry.file);
      continue;
    }
    occupied += entry.bytes;
    kept += 1;
  }
  return remove;
}

/** Bytes directly inside one scratch directory, which holds a single binary. */
async function scratchBytes(directory: string): Promise<number> {
  const names = await readdir(directory).catch(() => []);
  let total = 0;
  for (const name of names) {
    const info = await stat(path.join(directory, name)).catch(() => null);
    if (info?.isFile()) total += info.size;
  }
  return total;
}

/**
 * Consult the cache and act on what it says.
 *
 * Called on a miss, where a build follows and has to fit; and on a hit, where
 * nothing follows and the only question is whether anything here has stopped
 * being worth its bytes. The second call is the one that lets the machine give
 * space back on its own: eviction that runs only before a write cannot reach a
 * cache nobody writes to, which is precisely the state a cache full of
 * unreachable entries is in.
 */
async function evict(input: { root: string; incoming: boolean }): Promise<void> {
  const names = await readdir(input.root).catch((): string[] => []);
  const entries: CacheEntry[] = [];
  let largestBinary = 0;
  for (const name of names) {
    const file = path.join(input.root, name);
    const info = await stat(file).catch(() => null);
    if (!info) continue;
    if (info.isFile() && name.endsWith('.bin')) {
      entries.push({ file, bytes: info.size, usedAt: info.mtimeMs, kind: 'binary' });
      largestBinary = Math.max(largestBinary, info.size);
      continue;
    }
    if (info.isDirectory() && name.startsWith('build-')) {
      entries.push({
        file,
        bytes: await scratchBytes(file),
        usedAt: info.mtimeMs,
        kind: 'scratch',
      });
    }
  }
  const plan = evictionPlan(entries, {
    retainedBinaries: RETAINED_BINARIES,
    retainedBytes: RETAINED_BYTES,
    incomingBytes: input.incoming ? largestBinary || NOMINAL_BINARY_BYTES : 0,
    now: Date.now(),
  });
  for (const file of plan) {
    await rm(file, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** One `bun build --compile` takes seconds; a holder past this has stopped. */
const COMPILE_HOLD_LIMIT_MS = 180_000;

/** Use a binary already compiled for this name: touch it and plan eviction over the rest. */
async function reuseCompiled(root: string, cached: string): Promise<boolean> {
  // tolerates: a name not compiled yet; false says to compile.
  if (!(await stat(cached).catch(() => null))) return false;
  /* Touched on use, so eviction drops what nothing has asked for. */
  await utimes(cached, new Date(), new Date()).catch(() => undefined);
  /*
   * Touched first, then planned over: the entry about to be copied is the most recently used
   * one in the directory and cannot be the entry the plan drops.
   */
  await evict({ root, incoming: false });
  return true;
}

/**
 * Writes one binary to `staged`. `scratch` is the build's private directory, removed after the
 * build, for whatever the compile needs beside its output (an installation it compiles from).
 */
type CompileInto = (staged: string, scratch: string) => Promise<void>;

/** Compile privately and publish the binary under its name by one rename. */
async function compileAndPublish(root: string, compileInto: CompileInto, cached: string) {
  await evict({ root, incoming: true });
  const scratch = await mkdtemp(path.join(root, 'build-'));
  try {
    const staged = path.join(scratch, 'binary');
    await compileInto(staged, scratch);
    await publishByRename(staged, cached);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Copy the binary cached under `name` to `destination`, compiling it first when no process of the
 * run has. The name says what the binary was built from (a digest of its inputs), never a path or
 * a time, so a binary of other inputs is never looked at. Several test files reach one name
 * together: the first holds it and compiles, the others wait for the published binary
 * (`buildOnceUnderHold`, the protocol of `publishOnce`, here for one file the eviction counts).
 *
 * `onlyRun` gives `destination` as a second name of the cached file instead of a hundred megabytes
 * of its own. It is for a test that starts the program or reads it and does nothing else to it: the file is
 * shared by the run, so a write through the name would change the program of every other test, and
 * each new name moves its ctime, which a digest of the file taken meanwhile reads as a change.
 */
export async function cachedCompilation(input: {
  name: string;
  compileInto: CompileInto;
  destination: string;
  cacheRoot?: string;
  onlyRun?: boolean;
}): Promise<void> {
  const root = input.cacheRoot ?? CACHE_ROOT;
  const cached = path.join(root, `${input.name}.bin`);
  await buildOnceUnderHold({
    hold: `${cached}.hold`,
    reuse: () => reuseCompiled(root, cached),
    build: () => compileAndPublish(root, input.compileInto, cached),
    holdLimitMs: COMPILE_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `compiled-binary-hold-expired: ${cached}.hold is held by ${holder ?? 'a process that named no pid'} and ${cached} was never published`,
      ),
  });
  await mkdir(path.dirname(input.destination), { recursive: true });
  await rm(input.destination, { force: true });
  await (input.onlyRun ? link : copyFile)(cached, input.destination);
}

/**
 * A `buildBinary` that compiles each entrypoint once and copies it afterwards.
 *
 * Pass it to `installHostApps` from a test that needs real binaries but does
 * not need them built again. A test whose subject *is* the compilation should
 * pass nothing and let the installer compile.
 */
export function cachedBuildBinary(input: {
  sourceRoot: string;
  /**
   * Where the cache lives, when it is not the machine's.
   *
   * The default is one path per user under `os.tmpdir()`, decided by the module
   * and reachable from nothing — which is why the two consults below went a
   * release without a test saying they happened. A caller that supplies a root
   * can watch the cache behave instead of inferring it from two call sites.
   */
  cacheRoot?: string;
}): (entrypoint: string, destination: string) => Promise<void> {
  return async (entrypoint, destination) => {
    /*
     * The digest is in the name, so a stale entry is not judged — it is never
     * looked at. Sources that changed produce a different name and a build.
     */
    const digest = await sourceDigest(input.sourceRoot);
    await cachedCompilation({
      name: `${path.basename(entrypoint, '.ts')}-${digest}`,
      compileInto: (staged) => compile(entrypoint, staged),
      destination,
      ...(input.cacheRoot === undefined ? {} : { cacheRoot: input.cacheRoot }),
    });
  };
}
