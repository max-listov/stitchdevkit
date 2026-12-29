import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type CacheEntry,
  cachedBuildBinary,
  cachedCompilation,
  evictionPlan,
} from './fixtures/compiled-binary.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const tempRoot = temporaryRoots();

const MB = 1024 * 1024;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = 1_700_000_000_000;

function binary(file: string, usedAt: number, bytes = 95 * MB): CacheEntry {
  return { file, bytes, usedAt, kind: 'binary' };
}

function scratch(file: string, usedAt: number, bytes = 95 * MB): CacheEntry {
  return { file, bytes, usedAt, kind: 'scratch' };
}

/**
 * A cache whose side effect can stop somebody else's database is not paying for
 * itself.
 *
 * The digest key fixes staleness and deliberately survives a run — without it a
 * plain `bun test` would test an edited entrypoint through yesterday's binary.
 * What it had no answer for was growth: every edit produced a new digest, a new
 * ninety-five megabyte file, and the old one was never looked at again and
 * never removed. Measured on a developer machine in one working day: sixty-six
 * files, 6.3GB, a disk at 100%, and the first thing to notice was not the
 * developer but a shared PostgreSQL — it panicked on a checkpoint, came up in
 * recovery and answered `57P03` to every unrelated project on that machine.
 */
describe('the compiled binary cache stays inside a bound', () => {
  const budget = {
    retainedBinaries: 4,
    retainedBytes: 400 * MB,
    incomingBytes: 95 * MB,
    now: NOW,
  };

  test('an empty cache evicts nothing', () => {
    expect(evictionPlan([], budget)).toEqual([]);
  });

  /* The bound counts the build that is about to happen, not only what is there. */
  test('room is made for the build that follows', () => {
    const entries = [
      binary('a', NOW - 1),
      binary('b', NOW - 2),
      binary('c', NOW - 3),
      binary('d', NOW - 4),
    ];

    expect(evictionPlan(entries, budget)).toEqual(['d']);
  });

  test('least recently used goes first, not least recently built', () => {
    const entries = [
      binary('built-first-used-yesterday', NOW - 9000),
      binary('built-last-used-now', NOW - 1),
      binary('built-middle-used-recently', NOW - 2),
      binary('built-early-used-recently', NOW - 3),
      binary('built-early-used-long-ago', NOW - 8000),
    ];

    expect(evictionPlan(entries, budget)).toEqual([
      'built-early-used-long-ago',
      'built-first-used-yesterday',
    ]);
  });

  /* Bytes bound independently: four small entries are fine, two huge ones are not. */
  test('the byte budget bounds a cache that is under the count', () => {
    const entries = [
      binary('big-one', NOW - 1, 300 * MB),
      binary('big-two', NOW - 2, 300 * MB),
    ];

    expect(evictionPlan(entries, budget)).toEqual(['big-two']);
  });

  test('a cache already inside both bounds is left alone', () => {
    expect(evictionPlan([binary('only', NOW - 1, 10 * MB)], budget)).toEqual([]);
  });

  /**
   * The measured shape: a day of edits, each producing one more entry nobody
   * will ever ask for again. What matters is that the answer is bounded rather
   * than proportional to how many times somebody edited an entrypoint.
   */
  test('a day of edits collapses to the bound', () => {
    const entries = Array.from({ length: 66 }, (_unused, index) =>
      binary(`binary-${index}`, NOW - index),
    );

    expect(evictionPlan(entries, budget)).toHaveLength(63);
  });
});

/**
 * The half of the bound that was declared and not enforced.
 *
 * The count reserved a slot for the incoming binary; the byte total started at
 * zero. So a cache comfortably under the count and exactly at the byte budget
 * evicted nothing and then wrote one more ~95MB file on top of a full budget —
 * over by exactly one file, every time, which is what the comment above the
 * function said it existed to prevent.
 */
describe('the byte budget includes the binary about to be written', () => {
  const budget = {
    retainedBinaries: 10,
    retainedBytes: 400 * MB,
    incomingBytes: 100 * MB,
    now: NOW,
  };

  test('a cache exactly at the budget makes room for the incoming binary', () => {
    const entries = Array.from({ length: 4 }, (_unused, index) =>
      binary(`binary-${index}`, NOW - index, 100 * MB),
    );

    /* Four kept plus the write is 500MB against a 400MB budget. */
    expect(evictionPlan(entries, budget)).toEqual(['binary-3']);
  });

  test('what survives plus the incoming binary is within the budget', () => {
    const entries = Array.from({ length: 4 }, (_unused, index) =>
      binary(`binary-${index}`, NOW - index, 100 * MB),
    );
    const removed = new Set(evictionPlan(entries, budget));

    const kept = entries
      .filter((entry) => !removed.has(entry.file))
      .reduce((total, entry) => total + entry.bytes, 0);
    expect(kept + budget.incomingBytes).toBeLessThanOrEqual(budget.retainedBytes);
  });
});

/**
 * An unbounded leak inside a bounded cache.
 *
 * `cachedBuildBinary` removes its scratch directory in a `finally`, which
 * covers a throw and nothing else — a worker killed by a timeout, an OOM or an
 * interrupted gate run leaves a directory holding a partial ~95MB binary. The
 * accounting read `*.bin` and skipped everything else in the directory, so
 * those bytes were neither counted nor removed: the filter that produced the
 * number was narrower than the directory the number claimed to describe.
 */
describe('the accounting reads the whole directory, not only its binaries', () => {
  const budget = {
    retainedBinaries: 10,
    retainedBytes: 400 * MB,
    incomingBytes: 95 * MB,
    now: NOW,
  };

  test('a build directory no run came back for is removed', () => {
    const entries = [
      scratch('build-abandoned', NOW - 31 * MINUTE),
      binary('recent', NOW - 1, 10 * MB),
    ];

    expect(evictionPlan(entries, budget)).toEqual(['build-abandoned']);
  });

  /* A sibling worker is mid-compile: those bytes are real, and not ours to delete. */
  test('a build directory a live run is writing into is left alone', () => {
    const entries = [scratch('build-live', NOW - MINUTE)];

    expect(evictionPlan(entries, budget)).toEqual([]);
  });

  test('a live build directory still occupies the budget it is using', () => {
    const binaries = [
      binary('b1', NOW - 1),
      binary('b2', NOW - 2),
      binary('b3', NOW - 3),
    ];

    /* Without the live 95MB scratch in the total, all three would have stayed. */
    expect(evictionPlan(binaries, budget)).toEqual([]);
    expect(
      evictionPlan([scratch('build-live', NOW - MINUTE), ...binaries], budget),
    ).toEqual(['b3']);
  });
});

/**
 * The bound says how large the cache may GROW, and nothing about how large it
 * may REST.
 *
 * Every plan above is consulted from the write path, so a cache nobody compiles
 * into is never read and never shrinks. Meanwhile the digest key means an entry
 * belonging to an edited source tree is not merely stale — it is unreachable,
 * because a hit requires a name no run will ever ask for again. Measured on a
 * development node: two roots, nine binaries, eight of them keyed to source
 * trees from two days earlier, every one inside both bounds and behaving
 * exactly as written. 0.72GiB came back because a person looked, which is the
 * defect: nothing but a person was ever going to.
 */
describe('an entry nobody asks for stops being worth its bytes', () => {
  const budget = {
    retainedBinaries: 16,
    retainedBytes: 2048 * MB,
    incomingBytes: 95 * MB,
    now: NOW,
  };

  test('a binary untouched for a day goes, though the cache is inside both bounds', () => {
    const entries = [
      binary('asked-for-today', NOW - MINUTE),
      binary('idle', NOW - DAY - MINUTE),
    ];

    expect(evictionPlan(entries, budget)).toEqual(['idle']);
  });

  /* The negative control: the same shape one minute inside the window keeps both. */
  test('a binary asked for within the day is kept', () => {
    const entries = [
      binary('asked-for-today', NOW - MINUTE),
      binary('idle', NOW - DAY + MINUTE),
    ];

    expect(evictionPlan(entries, budget)).toEqual([]);
  });

  /* Idleness is not a budget question: one entry in an otherwise empty cache. */
  test('the only entry in the cache goes when nothing has asked for it', () => {
    expect(evictionPlan([binary('alone', NOW - DAY - MINUTE, MB)], budget)).toEqual([
      'alone',
    ]);
  });

  test('the measured shape gives its bytes back on its own', () => {
    const entries = [
      ...Array.from({ length: 8 }, (_unused, index) =>
        binary(`two-days-old-${index}`, NOW - 2 * DAY),
      ),
      binary('todays', NOW - MINUTE),
    ];

    expect(evictionPlan(entries, budget)).toHaveLength(8);
  });
});

/**
 * A hit consults the cache too, and a consult with nothing incoming reserves
 * nothing.
 *
 * Eviction that runs only before a write cannot reach a cache nobody writes to,
 * so the idle rule above would fire only when somebody happened to compile —
 * the same lazy trap one level down. The hit path therefore plans as well, with
 * `incomingBytes: 0`: no build follows, so no slot is held for one. Without the
 * distinction a cache exactly at its count would drop an entry on every hit to
 * make room for a binary that is never written.
 */
describe('a consult with nothing incoming holds no room for it', () => {
  const budget = {
    retainedBinaries: 4,
    retainedBytes: 400 * MB,
    incomingBytes: 0,
    now: NOW,
  };

  test('a cache exactly at its count evicts nothing on a hit', () => {
    const entries = Array.from({ length: 4 }, (_unused, index) =>
      binary(`binary-${index}`, NOW - index),
    );

    expect(evictionPlan(entries, budget)).toEqual([]);
    /* The same cache with a build following must still make room for it. */
    expect(evictionPlan(entries, { ...budget, incomingBytes: 95 * MB })).toEqual([
      'binary-3',
    ]);
  });

  test('the binary a hit is about to serve is never the one dropped', () => {
    /* `cachedBuildBinary` touches the entry before planning, so it is newest. */
    const served = binary('served', NOW);
    const entries = [
      served,
      ...Array.from({ length: 8 }, (_unused, index) =>
        binary(`older-${index}`, NOW - index - 1),
      ),
    ];

    expect(evictionPlan(entries, budget)).not.toContain(served.file);
  });
});

/**
 * The plan above is only a decision; something has to ask for it.
 *
 * Eviction used to be reachable from the write path alone, so a cache nobody
 * compiled into was never read and never shrank — the entries most certain to
 * be unreachable sat in the directory least likely to be consulted. Both
 * branches of `cachedBuildBinary` now consult, and this exercises the branch
 * that was missing: a hit, where nothing is built and the only work done is
 * deciding what has stopped being worth its bytes.
 *
 * It runs no compiler. The cached entry is planted rather than built, because
 * the subject is the consult and not the ~95MB the real one costs.
 */
describe('a hit consults the cache, not only a miss', () => {
  async function cacheWith(idleAt: Date): Promise<{
    root: string;
    sourceRoot: string;
    servedName: string;
    destination: string;
  }> {
    const root = await tempRoot('devkit-cache-root-');
    const sourceRoot = await tempRoot('devkit-cache-src-');
    await writeFile(path.join(sourceRoot, 'entry.ts'), 'export const version = 1;\n');

    const servedName = `entry-${await sourceDigest(sourceRoot)}.bin`;
    await writeFile(path.join(root, servedName), 'the binary this run asks for');

    /* A digest no run will ever ask for again: an edited tree left it behind. */
    const idle = path.join(root, 'entry-0123456789abcdef.bin');
    await writeFile(idle, 'unreachable by name, and until now immortal');
    await utimes(idle, idleAt, idleAt);

    return { root, sourceRoot, servedName, destination: path.join(root, 'out', 'entry') };
  }

  async function binariesAfterOneHit(idleAt: Date): Promise<{
    remaining: string[];
    copied: string;
    servedName: string;
    root: string;
  }> {
    const { root, sourceRoot, servedName, destination } = await cacheWith(idleAt);
    await cachedBuildBinary({ sourceRoot, cacheRoot: root })(
      path.join(sourceRoot, 'entry.ts'),
      destination,
    );
    const remaining = (await readdir(root))
      .filter((name) => name.endsWith('.bin'))
      .sort();
    return { remaining, copied: await readFile(destination, 'utf8'), servedName, root };
  }

  test('reading the cache is enough to drop what nobody asks for', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * DAY);
    const { remaining, copied, servedName, root } = await binariesAfterOneHit(twoDaysAgo);

    expect(remaining).toEqual([servedName]);
    /* The hit still served its binary: eviction is not the whole of the visit. */
    expect(copied).toBe('the binary this run asks for');
    await rm(root, { recursive: true, force: true });
  });

  /* The control: the same consult, one entry inside the window, nothing dropped. */
  test('a consult drops nothing when both entries are still asked for', async () => {
    const { remaining, servedName, root } = await binariesAfterOneHit(
      new Date(Date.now() - MINUTE),
    );

    expect(remaining).toEqual(['entry-0123456789abcdef.bin', servedName].sort());
    await rm(root, { recursive: true, force: true });
  });
});

test('a program is a file of its own unless its caller says it only runs it', async () => {
  const cacheRoot = await tempRoot('devkit-cache-only-run-');
  const cached = path.join(cacheRoot, 'planted.bin');
  await writeFile(cached, 'the program of the run');
  const give = async (name: string, onlyRun?: boolean) => {
    const destination = path.join(cacheRoot, 'out', name);
    await cachedCompilation({
      name: 'planted',
      cacheRoot,
      destination,
      ...(onlyRun === undefined ? {} : { onlyRun }),
      compileInto: async () => {
        throw new Error('the planted program was compiled again');
      },
    });
    return destination;
  };
  const [own, shared] = [await give('own'), await give('shared', true)];
  const inode = async (file: string) => (await stat(file)).ino;
  expect(await inode(own)).not.toBe(await inode(cached));
  expect(await inode(shared)).toBe(await inode(cached));
  /* A test that changes its own copy leaves the program of the run as it was. */
  await writeFile(own, 'changed by one test');
  expect(await readFile(cached, 'utf8')).toBe('the program of the run');
});

/*
 * Several test files reach one name together after an edit. One compiles; the others wait for the
 * binary it publishes instead of each compiling ninety-five megabytes of the same bytes. The
 * holder here is this process, which is alive, and the binary is planted rather than compiled:
 * a caller that compiled instead of waiting would copy a real binary, not the planted text.
 */
test('a name another live process is compiling is waited for, not compiled again', async () => {
  const root = await tempRoot('devkit-cache-held-');
  const sourceRoot = await tempRoot('devkit-cache-held-src-');
  await writeFile(path.join(sourceRoot, 'entry.ts'), 'export const version = 1;\n');
  const cached = path.join(root, `entry-${await sourceDigest(sourceRoot)}.bin`);
  await mkdir(`${cached}.hold`);
  await writeFile(path.join(`${cached}.hold`, 'pid'), String(process.pid));
  const destination = path.join(root, 'out', 'entry');
  const served = cachedBuildBinary({ sourceRoot, cacheRoot: root })(
    path.join(sourceRoot, 'entry.ts'),
    destination,
  );
  let settled = false;
  const settle = () => {
    settled = true;
  };
  void served.then(settle, settle);
  // sleeps: a window in which a caller that did not wait would have started its own compilation.
  await Bun.sleep(300);
  expect(settled).toBe(false);
  await writeFile(cached, 'the binary the holder published');
  await rm(`${cached}.hold`, { recursive: true });
  await served;
  expect(await readFile(destination, 'utf8')).toBe('the binary the holder published');
});
