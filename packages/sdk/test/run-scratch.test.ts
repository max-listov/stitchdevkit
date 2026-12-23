import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { processAlive } from '../src/os-errno.ts';
import { acquireRunScratch, nextWatchDelay } from '../src/run-scratch.ts';
import { killRootedInSync, processesRootedIn } from '../src/run-scratch-processes.ts';
import {
  describeSweptRunScratch,
  scratchDirectoryBelongsToCurrentUser,
  sweepRunScratch,
} from '../src/run-scratch-sweep.ts';
import { writeRunScratchOwner } from './fixtures/run-scratch-owner.ts';

const tempRoot = temporaryRoots();

async function base(): Promise<string> {
  const root = await tempRoot('devkit-run-scratch-');
  return root;
}

async function ownedDirectory(
  root: string,
  name: string,
  owner: { pid: number } | null,
): Promise<string> {
  const directory = path.join(root, name);
  await mkdir(directory, { recursive: true });
  if (owner) {
    await writeRunScratchOwner(directory, {
      pid: owner.pid,
      prefix: 'lane',
      startedAt: new Date().toISOString(),
    });
  }
  return directory;
}

/**
 * Cleanup normally lives at the end of the happy path, and a run that dies does
 * not walk it. The debris never bothers the next run, so nobody sees it until
 * the disk of the whole machine is gone: 15 GiB of dead run directories once
 * took a shared host's root filesystem to zero bytes free, and every run that
 * produced them had exited hours or days earlier.
 */
describe('a run removes its scratch on any outcome', () => {
  test('a living owner keeps its directory and a dead one loses it', async () => {
    const root = await base();
    const alive = await ownedDirectory(root, 'lane-alive', { pid: process.pid });
    const dead = await ownedDirectory(root, 'lane-dead', { pid: 2 ** 22 - 1 });

    const swept = await sweepRunScratch({ prefix: 'lane', base: root });

    expect(swept.map((entry) => entry.directory)).toEqual([dead]);
    /* A slow gate is never swept out from under itself. */
    expect(await stat(alive).catch(() => null)).not.toBeNull();
    expect(await stat(dead).catch(() => null)).toBeNull();
  });

  test('a directory with no owner is left alone until the grace window passes', async () => {
    const root = await base();
    const orphan = await ownedDirectory(root, 'lane-orphan', null);
    const now = Date.now();

    /* Being created right now is indistinguishable from being fresh debris. */
    expect(
      await sweepRunScratch({
        prefix: 'lane',
        base: root,
        graceMs: 60_000,
        now: () => new Date(now),
      }),
    ).toEqual([]);
    expect(
      await sweepRunScratch({
        prefix: 'lane',
        base: root,
        graceMs: 60_000,
        now: () => new Date(now + 120_000),
      }).then((swept) => swept.map((entry) => entry.directory)),
    ).toEqual([orphan]);
  });

  test('nothing outside the prefix is ever touched', async () => {
    const root = await base();
    const stranger = await ownedDirectory(root, 'someone-else-1', null);
    expect(
      await sweepRunScratch({
        prefix: 'lane',
        base: root,
        graceMs: 0,
        now: () => new Date(Date.now() + 86_400_000),
      }),
    ).toEqual([]);
    expect(await stat(stranger).catch(() => null)).not.toBeNull();
  });

  test("a shared tmp directory owned by another user is outside this run's authority", () => {
    const metadata = { uid: 1_001 };
    expect(scratchDirectoryBelongsToCurrentUser(metadata, () => 1_002)).toBeFalse();
    expect(scratchDirectoryBelongsToCurrentUser(metadata, () => 1_001)).toBeTrue();
    /* A platform without POSIX uid ownership keeps the historical behaviour. */
    expect(scratchDirectoryBelongsToCurrentUser(metadata, null)).toBeTrue();
  });

  test('a process that is there is reported as there', () => {
    expect(processAlive(process.pid)).toBeTrue();
    expect(processAlive(2 ** 22 - 1)).toBeFalse();
    /* EPERM means somebody else owns it, which is not permission to delete it. */
    const forbidden = () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    expect(processAlive(1, forbidden)).toBeTrue();
  });

  test('releasing is idempotent and answers for the directory being gone', async () => {
    const root = await base();
    const scratch = await acquireRunScratch({ prefix: 'lane', base: root });
    await writeFile(path.join(scratch.root, 'work'), 'in progress\n');

    await scratch.release();
    await scratch.release();
    expect(await stat(scratch.root).catch(() => null)).toBeNull();
  });
});

/*
 * A build whose output names the path it was made in — Astro hashes the absolute path of an
 * island's component into its `uid` — gave new bytes in every fresh random directory. A named run
 * takes the same directory every time; a living run of the name refuses the second, and a dead
 * one's directory is swept and taken again.
 */
describe('a named run takes the same directory every time', () => {
  test('two runs of one name in a row get one path, and a random run never does', async () => {
    const root = await base();
    const first = await acquireRunScratch({
      prefix: 'lane',
      base: root,
      name: 'site-primary',
    });
    const path1 = first.root;
    await first.release();
    const second = await acquireRunScratch({
      prefix: 'lane',
      base: root,
      name: 'site-primary',
    });
    expect(second.root).toBe(path1);
    expect(path.basename(second.root)).toBe('lane-site-primary');
    await second.release();
    /* The control: without a name every run has a directory of its own. */
    const one = await acquireRunScratch({ prefix: 'lane', base: root });
    const two = await acquireRunScratch({ prefix: 'lane', base: root });
    expect(one.root).not.toBe(two.root);
    await one.release();
    await two.release();
  });

  test('a living run of the name refuses the second, and a dead one is swept for it', async () => {
    const root = await base();
    const living = await acquireRunScratch({ prefix: 'lane', base: root, name: 'site' });
    await expect(
      acquireRunScratch({ prefix: 'lane', base: root, name: 'site' }),
    ).rejects.toThrow(`run-scratch-busy: ${living.root}`);
    await living.release();

    const dead = await ownedDirectory(root, 'lane-site', { pid: 2 ** 22 - 1 });
    await writeFile(path.join(dead, 'left-by-a-killed-run'), 'x');
    const taken = await acquireRunScratch({ prefix: 'lane', base: root, name: 'site' });
    expect(taken.root).toBe(await realpath(dead));
    expect(await readdir(taken.root)).not.toContain('left-by-a-killed-run');
    await taken.release();
  });

  test('a name is one plain path segment', async () => {
    const root = await base();
    for (const name of ['../escape', 'a/b', '', '.hidden'])
      await expect(
        acquireRunScratch({ prefix: 'lane', base: root, name }),
      ).rejects.toThrow('run-scratch-name-invalid');
  });
});

/**
 * The acceptance, run rather than argued: three runs killed with the one signal
 * nothing can catch, and then a fourth that finds the base empty of its prefix.
 *
 * `SIGKILL` and the OOM killer reach no handler anywhere, which is exactly why
 * a finalizer is not enough and the next run has to sweep.
 */
describe('runs killed mid-flight leave nothing behind', () => {
  test('a series of SIGKILLed runs is swept by the run that follows them', async () => {
    const root = await base();
    const script = path.join(root, 'lane.ts');
    await writeFile(
      script,
      [
        `import { acquireRunScratch } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run-scratch.ts'))};`,
        `const scratch = await acquireRunScratch({ prefix: 'lane', base: ${JSON.stringify(root)} });`,
        'console.log(scratch.root);',
        'await new Promise(() => {});',
      ].join('\n'),
    );

    const killed: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const child = spawnUnderTest(['bun', script], { stdout: 'pipe', stderr: 'ignore' });
      const reader = child.stdout.getReader();
      const chunk = await reader.read();
      killed.push(new TextDecoder().decode(chunk.value).trim());
      await reader.cancel();
      child.kill('SIGKILL');
      await child.exited;
    }

    expect(new Set(killed).size).toBe(3);
    /*
     * Each run swept its predecessor on the way in, so only the last one is
     * still on disk — that is the second layer working during the series rather
     * than only after it.
     */
    const last = killed.at(-1);
    expect(await stat(String(last)).catch(() => null)).not.toBeNull();
    for (const directory of killed.slice(0, -1)) {
      expect(await stat(directory).catch(() => null)).toBeNull();
    }

    const swept: string[][] = [];
    const scratch = await acquireRunScratch({
      prefix: 'lane',
      base: root,
      onSweep: (entries) => swept.push(entries.map((entry) => entry.directory)),
    });
    await scratch.release();

    expect(swept.flat()).toEqual([String(last)]);
    /* The acceptance: nothing of this prefix survives the run that follows. */
    const left = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('lane-'))
      .map((entry) => entry.name);
    expect(left).toEqual([]);
  }, 120_000);

  test('a run that dies of a signal it can catch removes its own directory', async () => {
    const root = await base();
    const script = path.join(root, 'lane-signal.ts');
    await writeFile(
      script,
      [
        `import { acquireRunScratch } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run-scratch.ts'))};`,
        `const scratch = await acquireRunScratch({ prefix: 'signal', base: ${JSON.stringify(root)} });`,
        'console.log(scratch.root);',
        'await new Promise(() => {});',
      ].join('\n'),
    );

    const child = spawnUnderTest(['bun', script], { stdout: 'pipe', stderr: 'ignore' });
    const reader = child.stdout.getReader();
    const directory = new TextDecoder().decode((await reader.read()).value).trim();
    await reader.cancel();
    child.kill('SIGTERM');
    await child.exited;

    /* Removed by the dying process itself, with no next run involved. */
    expect(await stat(directory).catch(() => null)).toBeNull();
  }, 120_000);
});

/**
 * The rule, kept by a gate rather than by memory.
 *
 * Every fixture takes its working directory from `os.tmpdir()`, so the gate run
 * points that at the one directory it owns and a killed run leaves exactly one
 * thing behind. A literal `/tmp` path opts out of that silently: nothing fails,
 * the debris simply lands somewhere nobody sweeps. Shipped source and scripts
 * have no exception to it. The places a test names absolutely on purpose are
 * listed, with their reasons, in `test/temporary-roots-are-shared.test.ts`.
 */
describe('no run writes its scratch outside the root it owns', () => {
  test('every scratch directory is taken from os.tmpdir()', async () => {
    const repository = path.resolve(import.meta.dir, '../../..');
    const offenders: string[] = [];
    for (const area of ['packages', 'scripts']) {
      const entries = await readdir(path.join(repository, area), {
        withFileTypes: true,
        recursive: true,
      }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
        const file = path.join(entry.parentPath, entry.name);
        const relative = path.relative(repository, file);
        if (!SWEPT_SCRATCH_AREAS.test(relative)) continue;
        const source = await Bun.file(file).text();
        for (const match of source.matchAll(/mkdtemp\('\/tmp\/[^']*'\)/g))
          offenders.push(`${relative}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * The rule above asks WHERE a scratch is taken. It never asked WHO SWEEPS IT,
   * and that is the half that cost the disk.
   *
   * `mkdtemp(path.join(os.tmpdir(), 'devkit-direct-gates-'))` passes the rule
   * above without complaint: the location is correct, the directory is removed
   * in a `finally`, and every ending except the one that happens reaches it. A
   * run killed by a signal does not, and that one line was the engine's largest
   * producer of scratch — 2.7 and 5.0 GB measured on a shared host, 7.7 GB left
   * in a day, three later runs failing inside a database with no space to write.
   *
   * The mechanism to hold it existed in this very file's subject. The two
   * biggest producers were simply not using it, and nothing said so.
   */
  const ALLOWED_UNSWEPT_TMP_SCRATCH: readonly string[] = [
    /*
     * Fixture roots of a few kilobytes, created and removed inside one
     * function. Reaching for the sweeper here would make `stitchdevkit` a
     * hard requirement of a package that declares it optional — a real cost
     * against debris that is not measurable.
     */
    'packages/sdk/quality/src/declared-requirements-shapes.ts',
    /*
     * Pure-Node ESM lightweight subpath (`stitchdevkit/release/npm`): cannot
     * pull in `run-scratch.ts` (`bun:ffi` / `Bun.*`), and cleans up its 0o700
     * isolated verification directory inside `try/catch` with `AggregateError`.
     */
    'packages/sdk/release/src/npm/verify.ts',
  ];

  /** A file takes tmp scratch when it names both the maker and the place. */
  function takesUnsweptTmpScratch(source: string): boolean {
    return /\bmkdtemp\s*\(/.test(source) && /\btmpdir\s*\(\s*\)/.test(source);
  }

  test('the detector sees a bespoke tmp scratch and not a swept one', () => {
    expect(
      takesUnsweptTmpScratch("await mkdtemp(path.join(os.tmpdir(), 'devkit-x-'))"),
    ).toBeTrue();
    /* The negative control: the mechanism's own callers must not read as offenders. */
    expect(
      takesUnsweptTmpScratch("await acquireRunScratch({ prefix: 'devkit-x' })"),
    ).toBeFalse();
    /* Nor a mkdtemp that is deliberately somewhere else than the shared tmp. */
    expect(
      takesUnsweptTmpScratch("await mkdtemp(path.join(consumerRoot, '.stage-'))"),
    ).toBeFalse();
  });

  /**
   * `scripts/` is inside the rule and `test/` is outside it, and the difference
   * is a mechanism rather than a preference. A test run already takes a scratch
   * root of its own and points `TMPDIR` at it, so every fixture directory a test
   * creates dies with the run that created it — the containment is real and
   * demanding a second one inside it would buy nothing. A script has no such
   * parent: it is what a person types, and the one that leaked gigabytes was
   * exactly that.
   */
  const SWEPT_SCRATCH_AREAS =
    /^(packages\/[^/]+\/(?:(?:release|quality)\/)?src|scripts)\//;

  test('every tmp scratch in shipped source is taken through the sweeper', async () => {
    const repository = path.resolve(import.meta.dir, '../../..');
    const offenders: string[] = [];
    const entries = (
      await Promise.all(
        ['packages', 'scripts'].map(async (area) =>
          (
            await readdir(path.join(repository, area), {
              withFileTypes: true,
              recursive: true,
            })
          ).map((entry) => path.join(entry.parentPath, entry.name)),
        ),
      )
    ).flat();
    for (const file of entries) {
      if (!file.endsWith('.ts')) continue;
      const relative = path.relative(repository, file);
      /* The mechanism itself is where `mkdtemp` is allowed to live. */
      if (!SWEPT_SCRATCH_AREAS.test(relative)) continue;
      if (relative === 'packages/sdk/src/run-scratch.ts') continue;
      if (ALLOWED_UNSWEPT_TMP_SCRATCH.includes(relative)) continue;
      if (takesUnsweptTmpScratch(await Bun.file(file).text())) offenders.push(relative);
    }
    expect(offenders.sort()).toEqual([]);
  });

  test('the unswept exceptions are still unswept, so the list cannot rot', async () => {
    const repository = path.resolve(import.meta.dir, '../../..');
    for (const allowed of ALLOWED_UNSWEPT_TMP_SCRATCH) {
      const file = Bun.file(path.join(repository, allowed));
      expect(await file.exists()).toBeTrue();
      expect(takesUnsweptTmpScratch(await file.text())).toBeTrue();
    }
  });
});

/**
 * The acceptance said a run that fills its scratch "gets a refusal at itself
 * rather than a machine at zero bytes free". What was built measured *after*
 * the suite finished — which is the wrong moment for the failure it exists to
 * prevent, because a run that fills the disk learns about its ceiling once
 * there is nothing left to fill.
 *
 * A quota needs privileges an unprivileged run does not have. Measuring on an
 * interval does not, and it is a real bound: the run stops itself, and only
 * itself. The difference from a quota is a window, not a principle, and the
 * window is named in the verdict rather than hidden.
 */
describe('a run past its ceiling is stopped while it is still running', () => {
  test('the watchdog fires during the work, not after it', async () => {
    const base = await tempRoot('devkit-run-scratch-watch-');
    const scratch = await acquireRunScratch({
      prefix: 'watched',
      base,
      ceilingBytes: 32 * 1_024,
    });

    let stopped: string | null = null;
    let writes = 0;
    const stopWatching = scratch.watchCeiling({
      intervalMs: 5,
      onExceeded: (reason) => {
        stopped = reason;
      },
    });

    /* Work that keeps writing until something tells it to stop. */
    while (stopped === null && writes < 200) {
      writes += 1;
      await writeFile(path.join(scratch.root, `chunk-${writes}`), 'x'.repeat(8 * 1_024));
      // sleeps: paces a writer so the ceiling watch samples it between writes.
      await Bun.sleep(2);
    }
    stopWatching();

    expect(stopped).not.toBeNull();
    /* Stopped mid-work: far fewer writes than the loop would have made. */
    expect(writes).toBeLessThan(200);
    expect(String(stopped)).toContain('run-scratch-ceiling-exceeded');
    /* The gap between this and a filesystem quota is stated, not hidden. */
    expect(String(stopped)).toMatch(/Measured \d+ms after the walk before/u);
    await scratch.release();
  });

  test('a tree that is slow to walk is walked less often, and at every interval near its ceiling', () => {
    const delay = (walkMs: number, written: number) =>
      nextWatchDelay({ intervalMs: 2_000, walkMs, written, ceilingBytes: 1_000 });
    expect(delay(5, 100)).toBe(2_000);
    expect(delay(550, 100)).toBe(5_500);
    expect(delay(5_000, 100)).toBe(10_000);
    expect(delay(550, 750)).toBe(5_500);
    expect(delay(550, 751)).toBe(2_000);
  });

  test('a run inside its ceiling is never interrupted, however long it runs', async () => {
    const base = await tempRoot('devkit-run-scratch-watch-');
    const scratch = await acquireRunScratch({
      prefix: 'watched',
      base,
      ceilingBytes: 4 * 1_024 * 1_024,
    });

    let stopped = false;
    const stopWatching = scratch.watchCeiling({
      intervalMs: 5,
      onExceeded: () => {
        stopped = true;
      },
    });
    await writeFile(path.join(scratch.root, 'small'), 'x'.repeat(16 * 1_024));
    // sleeps: a quiet window: a scratch under its ceiling must not stop the run.
    await Bun.sleep(40);
    stopWatching();

    expect(stopped).toBe(false);
    await scratch.release();
  });

  test('a scratch that can no longer be measured stops the run instead of reading as empty', async () => {
    const base = await tempRoot('devkit-run-scratch-watch-');
    const scratch = await acquireRunScratch({
      prefix: 'unmeasurable',
      base,
      ceilingBytes: 4 * 1_024 * 1_024,
    });
    await rm(scratch.root, { recursive: true });

    let stopped: string | null = null;
    const stopWatching = scratch.watchCeiling({
      intervalMs: 5,
      onExceeded: (reason) => {
        stopped = reason;
      },
    });
    await until(() => stopped !== null, 2_000, 'the ceiling watch stopped the run');
    stopWatching();

    expect(String(stopped)).toContain('run-scratch-ceiling-unverifiable');
    await expect(scratch.assertWithinCeiling()).rejects.toThrow(
      'run-scratch-measurement-unavailable',
    );
    await expect(scratch.measure()).rejects.toThrow(
      'run-scratch-measurement-unavailable',
    );
    await scratch.release();
  });

  test('a scratch with no ceiling declares none rather than pretending to one', async () => {
    const base = await tempRoot('devkit-run-scratch-watch-');
    const scratch = await acquireRunScratch({ prefix: 'unwatched', base });

    let stopped = false;
    const stopWatching = scratch.watchCeiling({
      intervalMs: 5,
      onExceeded: () => {
        stopped = true;
      },
    });
    await writeFile(path.join(scratch.root, 'large'), 'x'.repeat(256 * 1_024));
    // sleeps: lets the watch sample the large file before the test releases it.
    await Bun.sleep(30);
    stopWatching();

    expect(stopped).toBe(false);
    /* And nothing is asserted after the fact either: there is no ceiling. */
    await scratch.assertWithinCeiling();
    await scratch.release();
  });
});

/**
 * Giving back the directory is half of giving back the run.
 *
 * A gate run starts a process supervisor inside its scratch. The directory was
 * swept on every observable exit; the supervisor was swept by nothing. Measured
 * on a shared node: six daemons still running seven days later, their scratch
 * long gone, holding memory on the machine where the next release then died for
 * want of it. The mechanism that names an owner and sweeps by its liveness had
 * no opinion about processes at all.
 */
/** The pids, when the platform can be read at all; the test that owns the other case is below. */
async function rootedPids(root: string): Promise<number[]> {
  const answer = await processesRootedIn(root);
  if (!answer.known) throw new Error(`this platform could not be read: ${answer.reason}`);
  return answer.pids;
}

describe('a run gives back what it started, not only where it worked', () => {
  test('a process living inside the scratch does not outlive it', async () => {
    const scratch = await acquireRunScratch({ prefix: 'devkit-rooted-process' });
    const child = spawnUnderTest(['bun', '-e', 'await Bun.sleep(60_000)'], {
      cwd: scratch.root,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    /* Its working directory is the scratch, which is how the kernel names it ours. */
    expect(await rootedPids(scratch.root)).toContain(child.pid);

    await scratch.release();

    expect(processAlive(child.pid)).toBe(false);
    expect(await rootedPids(scratch.root)).toEqual([]);
  });

  /*
   * The control that keeps this narrow: a run answers for what is inside its own
   * directory and for nothing else. A sweep that reached further would be a run
   * killing its neighbours, which is worse than the leak it fixes.
   */
  test('a process working elsewhere is left alone', async () => {
    const scratch = await acquireRunScratch({ prefix: 'devkit-rooted-neighbour' });
    const elsewhere = await tempRoot('devkit-rooted-outside-');
    const child = spawnUnderTest(['bun', '-e', 'await Bun.sleep(60_000)'], {
      cwd: elsewhere,
      stdout: 'ignore',
      stderr: 'ignore',
    });

    expect(await rootedPids(scratch.root)).not.toContain(child.pid);
    await scratch.release();
    expect(processAlive(child.pid)).toBe(true);

    await stopProcessGroup(child);
    await rm(elsewhere, { recursive: true, force: true });
  });

  test('what the release says goes to stderr and leaves the answer on stdout alone', async () => {
    const root = await base();
    const script = path.join(root, 'answer.ts');
    await writeFile(
      script,
      [
        `import { acquireRunScratch } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run-scratch.ts'))};`,
        `const scratch = await acquireRunScratch({ prefix: 'answer', base: ${JSON.stringify(root)} });`,
        "const left = Bun.spawn(['bun', '-e', 'await Bun.sleep(60_000)'], { cwd: scratch.root, stdout: 'ignore', stderr: 'ignore' });",
        'await scratch.release();',
        'await left.exited;',
        "console.log(JSON.stringify({ answer: 'packed' }));",
      ].join('\n'),
    );
    const run = await collectProcess(
      spawnUnderTest(['bun', script], { stdout: 'pipe', stderr: 'pipe' }),
    );
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ answer: 'packed' });
    expect(run.stderr).toContain('→ stopped 1 process(es) this run left inside answer-');
  }, 120_000);

  /* And it never reaches for the process asking the question. */
  test('the running process is never its own orphan', async () => {
    const scratch = await acquireRunScratch({ prefix: 'devkit-rooted-self' });

    expect(await rootedPids(scratch.root)).not.toContain(process.pid);

    await scratch.release();
  });
});

/*
 * The finding this covers came from reading, not from an incident, and it is the
 * kind that fires once and expensively: on macOS there is no `/proc`, so the
 * lookup read an empty directory and answered "no processes inside" — an answer
 * indistinguishable from the truth and wrong on every machine of that kind. The
 * protection against removing a directory from under live processes was not
 * degraded there, it was absent.
 */
describe('a platform whose processes cannot be read says so', () => {
  test('lsof answers for macOS, and its pids are the answer', async () => {
    const root = ['', 'tmp', 'devkit-rooted-fixture'].join('/');
    const calls: { command: string; args: string[] }[] = [];
    const answer = await processesRootedIn(root, {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      run: async (command, args) => {
        calls.push({ command, args });
        /*
         * `-F pn` output: one field per line, `p` for the pid, `f` and `n` for each of its files.
         * The listing is of every process: those outside the directory, and one in a directory
         * whose name only begins like it, are not inside.
         */
        return {
          code: 0,
          stdout: `p4242\nfcwd\nn${root}/work\nftxt\nn${root}\np5150\nfcwd\nn${root}/other\np6000\nfcwd\nn/home/example-user\nftxt\nn/usr/bin/zsh\np7000\nfcwd\nn${root}-neighbour\n`,
        };
      },
    });
    expect(answer.known).toBe(true);
    if (!answer.known) throw new Error('expected a readable platform');
    /* Each process once, however many of its files are under the directory. */
    expect(answer.pids).toEqual([4242, 5150]);
    /* One listing of every process, not a walk of the directory's tree. */
    expect(calls[0]?.args).toEqual(['-n', '-d', 'cwd,txt', '-F', 'pn']);
  });

  /*
   * On macOS a temporary directory is a link — `/tmp` and `/var/folders` live under `/private` —
   * and lsof names the path the kernel has. A process there is inside the directory however the
   * run spelled it, or the directory is removed from under it.
   */
  test('a process lsof names by the kernel path of a linked directory is inside it', async () => {
    const base = await tempRoot('devkit-rooted-link-');
    const real = path.join(base, 'real');
    const link = path.join(base, 'link');
    await mkdir(real);
    await symlink(real, link);
    const listing = { code: 0, stdout: `p4242\nfcwd\nn${real}/work\n`, stderr: '' };
    const answer = await processesRootedIn(link, {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      run: async () => listing,
    });
    expect(answer).toEqual({ known: true, pids: [4242], unchecked: [] });
    const killed: number[] = [];
    expect(
      killRootedInSync(link, {
        platform: 'darwin',
        lsof: '/usr/sbin/lsof',
        runSync: () => listing,
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
      }),
    ).toEqual({ killed: [4242], unknown: null });
    expect(killed).toEqual([4242]);
  });

  test('a platform with neither /proc nor lsof is not read as empty', async () => {
    const answer = await processesRootedIn(
      ['', 'tmp', 'devkit-rooted-fixture'].join('/'),
      {
        platform: 'darwin',
        lsof: null,
        run: async () => {
          throw new Error('nothing may be run when there is nothing to run');
        },
      },
    );
    expect(answer.known).toBe(false);
    if (answer.known) throw new Error('expected an unreadable platform');
    expect(answer.reason).toContain('lsof');
  });

  test('a lookup that could not run is unknown, not empty', async () => {
    const answer = await processesRootedIn(
      ['', 'tmp', 'devkit-rooted-fixture'].join('/'),
      {
        platform: 'darwin',
        lsof: '/usr/sbin/lsof',
        run: async () => {
          throw new Error('spawn refused');
        },
      },
    );
    expect(answer.known).toBe(false);
    if (answer.known) throw new Error('expected an unreadable platform');
    expect(answer.reason).toContain('spawn refused');
  });

  /*
   * A lookup that ran out of time has written part of its answer, and a partial
   * list is worse than none: it reads as "these are the processes inside" while
   * whatever it had not reached yet is missing. `+D` walks the whole tree, so this
   * happens on a large scratch — which is where something is most likely to be
   * running. The default lookup turns its own timeout into a thrown error for
   * exactly this reason; here the injected one stands in for it.
   */
  test('a lookup abandoned halfway is unknown, not a shorter list', async () => {
    const answer = await processesRootedIn(
      ['', 'tmp', 'devkit-rooted-fixture'].join('/'),
      {
        platform: 'darwin',
        lsof: '/usr/sbin/lsof',
        run: async () => {
          throw new Error('the process lookup did not finish within 45000ms');
        },
      },
    );
    expect(answer.known).toBe(false);
    if (answer.known) throw new Error('expected an unreadable platform');
    expect(answer.reason).toContain('did not finish');
  });

  /* `lsof` exits non-zero when nothing matches, which is an answer, not a failure. */
  test('no match is an empty list, because the tool was asked and answered', async () => {
    const answer = await processesRootedIn(
      ['', 'tmp', 'devkit-rooted-fixture'].join('/'),
      {
        platform: 'darwin',
        lsof: '/usr/sbin/lsof',
        run: async () => ({ code: 1, stdout: '' }),
      },
    );
    expect(answer.known).toBe(true);
    if (!answer.known) throw new Error('expected a readable platform');
    expect(answer.pids).toEqual([]);
  });
});

describe('a swept tree that could not be read is reported as unmeasured, not as empty', () => {
  test('the sweep line counts unmeasured directories and sums only measured bytes', () => {
    const line = describeSweptRunScratch([
      { directory: '/scratch/a', treeBytes: 2_097_152 },
      { directory: '/scratch/b', treeBytes: null },
    ]);
    expect(line).toContain('2.0 MiB of tree (1 unmeasured)');
    expect(
      describeSweptRunScratch([{ directory: '/scratch/a', treeBytes: 0 }]),
    ).not.toContain('unmeasured');
  });
});

/* A Mac's temporary directory sits behind `/var` → `/private/var`; a node root may not be reached through a link. */
test('a run scratch is handed out by its real path when its base is reached through a link', async () => {
  const real = await tempRoot('scratch-real-base-');
  const link = path.join(await tempRoot('scratch-link-base-'), 'var');
  await symlink(real, link);
  const scratch = await acquireRunScratch({ prefix: 'linked-base', base: link });
  try {
    expect(path.dirname(scratch.root)).toBe(real);
    expect(scratch.root.startsWith(link)).toBeFalse();
  } finally {
    await scratch.release();
  }
});
