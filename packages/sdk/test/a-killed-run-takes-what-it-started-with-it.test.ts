import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { z } from 'zod';
import { runUnprivileged } from '../../../test/fixtures/as-unprivileged.ts';
import { spawnUnderTest, stopProcessGroup } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { acquireRunScratch } from '../src/run-scratch.ts';
import { killRootedInSync, processesRootedIn } from '../src/run-scratch-processes.ts';

const tempRoot = temporaryRoots();

/*
 * The scratch directory used to go on every exit the run could observe, and the
 * process supervisor the run had started inside it stayed: a gate that died of
 * `SIGTERM` or called `process.exit` left a daemon alive for days with the
 * directory it served long gone. The mechanism that finds such processes lived
 * only in the asynchronous `release()`, which neither a signal handler nor an
 * exit handler can await.
 *
 * Every case here runs a real child process that takes a scratch directory,
 * starts a detached daemon inside it (a stand-in for the supervisor: its
 * environment names the scratch the way a supervisor's home does) and a second
 * detached process outside it. The daemon must be there before the child dies,
 * or an empty result proves nothing; the outsider must still be there after,
 * or the mechanism is killing its neighbours.
 */
const RUN_SCRATCH = path.resolve(import.meta.dir, '../src/run-scratch.ts');
const RUN_SCRATCH_PROCESSES = path.resolve(
  import.meta.dir,
  '../src/run-scratch-processes.ts',
);

type DyingWay =
  | { kind: 'signal'; signal: 'SIGTERM' | 'SIGINT' | 'SIGHUP' }
  | { kind: 'exit-inside-try' }
  | { kind: 'return-without-release' };

function lane(base: string, dying: DyingWay): string {
  return [
    `import { acquireRunScratch } from ${JSON.stringify(RUN_SCRATCH)};`,
    `const scratch = await acquireRunScratch({ prefix: 'killed', base: ${JSON.stringify(base)} });`,
    `const idle = ['bun', '-e', 'setInterval(() => {}, 1000)'];`,
    `const daemon = Bun.spawn(idle, { cwd: scratch.root, env: { ...Bun.env, HOME: scratch.root + '/daemon-home' }, detached: true, stdout: 'ignore', stderr: 'ignore' });`,
    `const outsider = Bun.spawn(idle, { cwd: ${JSON.stringify(base)}, detached: true, stdout: 'ignore', stderr: 'ignore' });`,
    'daemon.unref();',
    'outsider.unref();',
    'console.log(JSON.stringify({ root: scratch.root, daemon: daemon.pid, outsider: outsider.pid }));',
    dying.kind === 'signal'
      ? 'await new Promise(() => {});'
      : dying.kind === 'exit-inside-try'
        ? 'try { await Bun.sleep(300); process.exit(1); } finally { await scratch.release(); }'
        : 'await Bun.sleep(300);',
  ].join('\n');
}

const stray = new Set<number>();
afterEach(() => {
  for (const pid of stray) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* Already gone, which is what the proof wanted. */
    }
  }
  stray.clear();
});

async function startRun(dying: DyingWay, existingBase?: string) {
  const base = existingBase ?? (await tempRoot('devkit-killed-run-'));
  const script = path.join(base, `lane-${Math.random().toString(36).slice(2)}.ts`);
  await writeFile(script, lane(base, dying));
  const child = spawnUnderTest(['bun', script], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = child.stdout.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  const held: { root: string; daemon: number; outsider: number } = JSON.parse(first);
  stray.add(held.daemon);
  stray.add(held.outsider);
  return { child, held, base };
}

const WAYS: DyingWay[] = [
  { kind: 'signal', signal: 'SIGTERM' },
  { kind: 'signal', signal: 'SIGINT' },
  { kind: 'signal', signal: 'SIGHUP' },
  { kind: 'exit-inside-try' },
  { kind: 'return-without-release' },
];

describe('a run that dies takes what it started inside its scratch with it', () => {
  for (const dying of WAYS) {
    test(`${dying.kind === 'signal' ? dying.signal : dying.kind}: the directory and the daemon inside it are gone, the outsider is not`, async () => {
      const { child, held } = await startRun(dying);

      /* Positive control: the daemon is really inside, so "gone" below is not "never there". */
      const before = await processesRootedIn(held.root);
      expect(before.known && before.pids.includes(held.daemon)).toBe(true);
      expect(before.known && before.pids.includes(held.outsider)).toBe(false);
      expect(isProcessRunning(held.daemon)).toBe(true);

      if (dying.kind === 'signal') child.kill(dying.signal);
      await child.exited;

      await until(
        () => !isProcessRunning(held.daemon),
        3_000,
        'the daemon the run started inside its scratch outlived the run',
      );
      expect(await stat(held.root).catch(() => null)).toBeNull();
      /* Negative control: a process working elsewhere is left alone. */
      expect(isProcessRunning(held.outsider)).toBe(true);
    }, 60_000);
  }
});

/*
 * `SIGKILL` and the OOM killer reach no handler, so the dead run removes nothing and stops
 * nothing. What is left is its directory, which still says which processes were its own, and
 * the next run of the same prefix is the only thing that will ever look at it.
 */
describe('the run that follows a killed one stops what it left running', () => {
  test('the sweep stops the dead run supervisor and leaves a live run and an outsider alone', async () => {
    const dead = await startRun({ kind: 'signal', signal: 'SIGTERM' });
    const alive = await startRun({ kind: 'signal', signal: 'SIGTERM' }, dead.base);
    try {
      dead.child.kill('SIGKILL');
      await dead.child.exited;
      /* The leak this exists for: the owner is gone and its supervisor and directory are not. */
      expect(isProcessRunning(dead.held.daemon)).toBe(true);
      expect(await stat(dead.held.root).catch(() => null)).not.toBeNull();

      const next = await acquireRunScratch({ prefix: 'killed', base: dead.base });
      await next.release();

      await until(
        () => !isProcessRunning(dead.held.daemon),
        3_000,
        'the sweep left the dead run supervisor alive',
      );
      expect(await stat(dead.held.root).catch(() => null)).toBeNull();
      /* Negative controls: a run whose owner lives keeps its directory and its daemon, and so does an outsider. */
      expect(await stat(alive.held.root).catch(() => null)).not.toBeNull();
      expect(isProcessRunning(alive.held.daemon)).toBe(true);
      expect(isProcessRunning(dead.held.outsider)).toBe(true);
    } finally {
      await stopProcessGroup(alive.child);
    }
  }, 60_000);
});

describe('a scratch base that cannot be written says what it is', () => {
  test('a base that is not there is named with that fact and keeps the platform error as the cause', async () => {
    const base = path.join(await tempRoot('devkit-no-base-'), 'missing');
    const refusal = await acquireRunScratch({ prefix: 'killed', base }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    if (!(refusal instanceof Error)) throw new Error('expected a refusal');
    expect(refusal.message).toContain('run-scratch-base-unwritable');
    expect(refusal.message).toContain(base);
    expect(refusal.message).toContain('it does not exist');
    expect(refusal.message).toContain('mode 1777');
    expect(refusal.cause).toBeInstanceOf(Error);
  });

  /* Root writes anywhere, so the refusal is asked of an account without root in every lane. */
  test('a base the run may not write is named with its mode and owner', async () => {
    const answer = await runUnprivileged(
      [
        "import { chmod, mkdir } from 'node:fs/promises';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        `import { acquireRunScratch } from ${JSON.stringify(RUN_SCRATCH)};`,
        "const base = path.join(os.tmpdir(), 'readonly-base');",
        'await mkdir(base);',
        'await chmod(base, 0o555);',
        "const refusal = await acquireRunScratch({ prefix: 'killed', base }).catch((error) => error);",
        'console.log(JSON.stringify({ message: refusal instanceof Error ? refusal.message : null }));',
      ].join('\n'),
    );
    const message = z.object({ message: z.string() }).parse(answer).message;
    expect(message).toContain('run-scratch-base-unwritable');
    expect(message).toContain('EACCES');
    expect(message).toMatch(/mode 555, owner uid \d+, this run uid \d+/);
  }, 60_000);
});

/** A process table fixture: one directory per pid holding `cwd`, `exe` and `environ`. */
async function procWith(
  inside: string,
  processes: Record<number, 'inside' | 'elsewhere' | 'in-environment' | 'unreadable'>,
): Promise<string> {
  const proc = await tempRoot('devkit-proc-');
  for (const [pid, kind] of Object.entries(processes)) {
    const directory = path.join(proc, pid);
    await mkdir(directory);
    if (kind === 'unreadable') {
      /* `readlink` of something that is not a link is `EINVAL`: neither absence nor a refusal. */
      await writeFile(path.join(directory, 'cwd'), 'not a link');
      continue;
    }
    await symlink(kind === 'inside' ? inside : '/', path.join(directory, 'cwd'));
    await symlink('/bin/sleep', path.join(directory, 'exe'));
    await writeFile(
      path.join(directory, 'environ'),
      kind === 'in-environment' ? `HOME=${inside}/home\0` : '',
    );
  }
  return proc;
}

describe('the synchronous stop names exactly what it kills', () => {
  test('it signals the processes inside the directory, by working directory or by environment, and nobody else', async () => {
    const inside = await tempRoot('devkit-inside-');
    const procRoot = await procWith(inside, {
      4101: 'inside',
      4102: 'elsewhere',
      4103: 'in-environment',
    });
    const signalled: Array<[number, string | number | undefined]> = [];
    const result = killRootedInSync(inside, {
      platform: 'linux',
      procRoot,
      kill: (pid, signal) => {
        signalled.push([pid, signal]);
        return true;
      },
    });
    expect(result.killed.sort()).toEqual([4101, 4103]);
    expect(signalled.sort()).toEqual([
      [4101, 'SIGKILL'],
      [4103, 'SIGKILL'],
    ]);
    expect(result.unknown).toBeNull();
  });

  test('the caller and its parent are never in the list', async () => {
    const inside = await tempRoot('devkit-inside-');
    const procRoot = await procWith(inside, {
      [process.pid]: 'inside',
      [process.ppid]: 'inside',
      4201: 'inside',
    });
    const signalled: number[] = [];
    killRootedInSync(inside, {
      platform: 'linux',
      procRoot,
      kill: (pid) => {
        signalled.push(pid);
        return true;
      },
    });
    expect(signalled).toEqual([4201]);
  });

  test('a process that cannot be read is named beside the ones that were stopped', async () => {
    const inside = await tempRoot('devkit-inside-');
    const procRoot = await procWith(inside, { 4301: 'inside', 4302: 'unreadable' });
    const result = killRootedInSync(inside, {
      platform: 'linux',
      procRoot,
      kill: () => true,
    });
    expect(result.killed).toEqual([4301]);
    expect(result.unknown).toContain('process 4302 could not be read');
  });

  /* A refused read needs an account root is not: the table is read by one without root in every lane. */
  test('a process of this account that refuses and predates the directory is not one this run left', async () => {
    const answer = await runUnprivileged(
      [
        "import { chmod, mkdir, symlink, utimes, writeFile } from 'node:fs/promises';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        `import { killRootedInSync } from ${JSON.stringify(RUN_SCRATCH_PROCESSES)};`,
        "const inside = path.join(os.tmpdir(), 'inside');",
        "const procRoot = path.join(os.tmpdir(), 'proc');",
        'await mkdir(inside);',
        'await mkdir(procRoot);',
        "for (const pid of ['4601', '4602']) {",
        '  const directory = path.join(procRoot, pid);',
        '  await mkdir(directory);',
        "  await symlink('/', path.join(directory, 'cwd'));",
        "  await symlink('/bin/sleep', path.join(directory, 'exe'));",
        "  await writeFile(path.join(directory, 'environ'), '');",
        '}',
        "await utimes(path.join(procRoot, '4601'), new Date(0), new Date(0));",
        "for (const pid of ['4601', '4602']) await chmod(path.join(procRoot, pid), 0o000);",
        "const result = killRootedInSync(inside, { platform: 'linux', procRoot, kill: () => true });",
        "for (const pid of ['4601', '4602']) await chmod(path.join(procRoot, pid), 0o755);",
        'console.log(JSON.stringify(result));',
      ].join('\n'),
    );
    const result = z
      .object({ killed: z.array(z.number()), unknown: z.string().nullable() })
      .parse(answer);
    expect(result.killed).toEqual([]);
    expect(result.unknown).not.toContain('process 4601');
    /* Negative control: one that started after the directory still cannot be vouched for. */
    expect(result.unknown).toContain('process 4602 refused to show what it holds');
  }, 60_000);

  test('a table that is not there, and a platform with no table, are not an empty answer', async () => {
    const base = await tempRoot('devkit-proc-base-');
    const missing = killRootedInSync('/x', {
      platform: 'linux',
      procRoot: path.join(base, 'no-proc'),
      kill: () => true,
    });
    expect(missing.killed).toEqual([]);
    expect(missing.unknown).toContain('does not exist');
    const elsewhere = killRootedInSync('/x', { platform: 'darwin', lsof: null });
    expect(elsewhere.killed).toEqual([]);
    expect(elsewhere.unknown).toContain('no /proc and no lsof');
    /* The PATH that was searched is named: a narrow PATH lacks a tool the platform has. */
    expect(elsewhere.unknown).toContain(
      `no lsof on PATH (${Bun.env.PATH ?? 'PATH unset'})`,
    );
  });

  /* macOS has no `/proc`; the handler asks `lsof` and waits for it in the same breath. */
  test('on a platform without /proc the handler stops what lsof names, and only a whole answer counts', () => {
    const signalled: number[] = [];
    const answered = killRootedInSync('/x', {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      runSync: () => ({
        code: 0,
        stdout: `p4242\nn/x/file\np${process.pid}\nn/x/own\n`,
        stderr: '',
      }),
      kill: (pid) => {
        signalled.push(pid);
        return true;
      },
    });
    expect(answered).toEqual({ killed: [4242], unknown: null });
    expect(signalled).toEqual([4242]);
    const partial = killRootedInSync('/x', {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      runSync: () => ({
        code: 2,
        stdout: 'p4242\n',
        stderr: "lsof: WARNING: can't stat()",
      }),
      kill: () => true,
    });
    expect(partial.killed).toEqual([]);
    expect(partial.unknown).toContain('lsof could not completely inspect the directory');
  });
});

describe('a signal that did not reach its process is reported, not swallowed', () => {
  const refusal = (code: string) => Object.assign(new Error(`kill ${code}`), { code });

  test('a process that is already gone is the outcome asked for and stays silent', async () => {
    const inside = await tempRoot('devkit-inside-');
    const procRoot = await procWith(inside, { 4401: 'inside' });
    const result = killRootedInSync(inside, {
      platform: 'linux',
      procRoot,
      kill: () => {
        throw refusal('ESRCH');
      },
    });
    expect(result.killed).toEqual([4401]);
    expect(result.unknown).toBeNull();
  });

  test('a process that refuses the signal is named, and is not counted as stopped', async () => {
    const inside = await tempRoot('devkit-inside-');
    const procRoot = await procWith(inside, { 4501: 'inside', 4502: 'inside' });
    const result = killRootedInSync(inside, {
      platform: 'linux',
      procRoot,
      kill: (pid) => {
        if (pid === 4502) throw refusal('EPERM');
        return true;
      },
    });
    expect(result.killed).toEqual([4501]);
    expect(result.unknown).toContain('1 process(es) could not be stopped');
    expect(result.unknown).toContain('process 4502 refused SIGKILL');
  });
});
