import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type {
  BuildAdmissionNotice,
  BuildWaitReason,
} from '../src/build/build-admission-contract.ts';
import { BuildAdmissionProgress } from '../src/build/build-admission-progress.ts';
import {
  BuildAdmissionRefusedError,
  buildCommandLabel,
  namedAdmissionRefusal,
} from '../src/build/build-resource-command.ts';
import { BUILD_RESOURCE_GUARD } from '../src/build/build-resource-guard.ts';

const tempRoot = temporaryRoots();

async function memAvailableBytes(): Promise<number> {
  const line = (await readFile('/proc/meminfo', 'utf8'))
    .split('\n')
    .find((entry) => entry.startsWith('MemAvailable:'));
  const kib = Number(line?.split(/\s+/)[1]);
  if (!Number.isFinite(kib)) throw new Error('MemAvailable is unreadable');
  return kib * 1024;
}

async function bench(): Promise<string> {
  const root = await tempRoot('devkit-admission-bench-');
  return root;
}

/**
 * The refusal a consumer is most likely to meet, fired rather than reasoned about.
 *
 * `BuildAdmissionRefusedError` shipped named, worded and never executed: the
 * branch is reached only when a node cannot keep its serving reserve, and the
 * only way a consumer can produce that is by exhausting a production machine.
 * A consumer said so — five releases under the declared budget, the ceiling
 * never touched, the error never seen — and removed the acceptance line from
 * their own side, correctly, because proving it needs a bench with a low
 * ceiling and they have none.
 *
 * The bench costs nothing to build. The floor the guard admits against arrives
 * as an argument, so a floor larger than the machine refuses on an idle host
 * without filling a single page of memory: the check is steered away from the
 * memory rather than the memory steered into the check.
 */
describe('a build that is never admitted says so', () => {
  async function runGuard(input: {
    root: string;
    minimumAvailableBytes: number;
    waitSeconds: number;
    commandLabel: string;
    /* The whole window unless a test is about the stall itself. */
    stallSeconds?: number;
    during?: (guard: {
      pid: number;
      turnFile: string;
      memoryStat: string;
      exited: Promise<number>;
    }) => Promise<void>;
  }): Promise<{ exitCode: number; refusal: string | null; elapsedMs: number }> {
    const locks = path.join(input.root, 'locks');
    const slice = path.join(input.root, 'slice');
    await mkdir(locks, { recursive: true });
    await mkdir(slice, { recursive: true });
    /* The guard reads the slice's own anon usage to add it back to what is free. */
    await writeFile(path.join(slice, 'memory.stat'), 'anon 0\nfile 0\n');
    const refusalFile = path.join(locks, 'refusal.json');

    const turnFile = path.join(locks, 'turn');
    const child = spawnUnderTest(
      [
        '/bin/bash',
        '-c',
        BUILD_RESOURCE_GUARD,
        'build-resource-guard',
        locks,
        '1',
        String(input.waitSeconds),
        String(process.pid),
        /* The owner birth time, read the way the guard reads it. */
        await ownerBirth(),
        'devkit-build-bench.scope',
        'bench',
        String(input.minimumAvailableBytes),
        slice,
        refusalFile,
        '256',
        path.join(locks, 'outcome.json'),
        turnFile,
        input.commandLabel,
        String(input.stallSeconds ?? 3_600),
        '/bin/true',
      ],
      { stdout: 'ignore' },
    );
    const startedAt = performance.now();
    try {
      const [exitCode] = await Promise.all([
        child.exited,
        input.during?.({
          pid: child.pid,
          turnFile,
          memoryStat: path.join(slice, 'memory.stat'),
          exited: child.exited,
        }),
      ]);
      return {
        exitCode,
        refusal: await readFile(refusalFile, 'utf8').catch(() => null),
        elapsedMs: performance.now() - startedAt,
      };
    } finally {
      await stopProcessGroup(child);
    }
  }

  async function ownerBirth(): Promise<string> {
    const record = await readFile(`/proc/${process.pid}/stat`, 'utf8');
    const rest = record.slice(record.lastIndexOf(') ') + 2).split(' ');
    const birth = rest[19];
    if (!birth) throw new Error('owner birth time is unreadable');
    return birth;
  }

  test('a floor larger than the machine refuses, and the refusal names the command', async () => {
    const root = await bench();

    const outcome = await runGuard({
      root,
      /* Larger than any machine this will run on, so headroom can never be met. */
      minimumAvailableBytes: 1024 * 1024 * 1024 * 1024,
      waitSeconds: 1,
      commandLabel: 'bun run build:frontend',
    });

    expect(outcome.exitCode).toBe(75);
    expect(outcome.refusal).not.toBeNull();
    const verdict = JSON.parse(outcome.refusal ?? '{}');
    expect(verdict).toMatchObject({
      buildAdmission: 'refused',
      reason: 'queue-timeout',
      constraint: 'serving-headroom',
      class: 'bench',
      commandLabel: 'bun run build:frontend',
    });
    expect(verdict.requiredMb).toBe(1024 * 1024);
    expect(verdict.availableMb).toBeGreaterThan(0);
  }, 60_000);

  /*
   * The positive control. Without it the case above proves only that the guard
   * can refuse, not that refusing is what the floor decides — a guard that
   * refused everything would pass it.
   */
  test('a floor the machine meets admits the command instead', async () => {
    const root = await bench();

    const outcome = await runGuard({
      root,
      minimumAvailableBytes: 1024 * 1024,
      waitSeconds: 1,
      commandLabel: 'bun run build:frontend',
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.refusal).toBeNull();
  }, 60_000);

  /* And the parent turns that file into the named error, which is the half a consumer sees. */
  test('the parent surfaces the refusal as its own error, with the numbers', async () => {
    const root = await bench();
    const file = path.join(root, 'refusal.json');
    await writeFile(
      file,
      JSON.stringify({
        buildAdmission: 'refused',
        reason: 'queue-timeout',
        constraint: 'serving-headroom',
        class: 'frontend',
        commandLabel: 'bun run build:frontend',
        requiredMb: 7236,
        availableMb: 2048,
        waitedSeconds: 42,
      }),
    );

    const error = await namedAdmissionRefusal(file);

    expect(error).toBeInstanceOf(BuildAdmissionRefusedError);
    expect(error?.message).toContain('7236 MiB had to be free, 2048 MiB was');
    expect(error?.message).toContain('did not run and did not fail');
  });

  /*
   * A build held out because every slot was busy is not short of memory, and
   * reciting memory at it sends the reader to measure the wrong thing.
   */
  test('a capacity refusal does not recite memory at the reader', () => {
    const error = new BuildAdmissionRefusedError({
      requiredMb: 7236,
      availableMb: 9000,
      constraint: 'capacity',
    });

    expect(error.message).toContain('the queue deadline expired before a slot');
    expect(error.message).not.toContain('7236');
  });

  /*
   * A shortfall nothing is returning ends when it stops moving, not when the
   * window does. The window here is long enough that reaching it would fail
   * the elapsed bound, so the refusal can only be the stall.
   */
  test('a floor nothing is moving toward refuses after the stall, not the window', async () => {
    const root = await bench();
    const outcome = await runGuard({
      root,
      minimumAvailableBytes: 1024 * 1024 * 1024 * 1024,
      waitSeconds: 120,
      stallSeconds: 1,
      commandLabel: 'bun run test',
    });
    expect(outcome.exitCode).toBe(75);
    expect(JSON.parse(outcome.refusal ?? '{}')).toMatchObject({
      reason: 'headroom-stalled',
      constraint: 'serving-headroom',
    });
    expect(outcome.elapsedMs).toBeLessThan(20_000);
    const error = await namedAdmissionRefusal(
      await (async () => {
        const file = path.join(root, 'verdict.json');
        await writeFile(file, outcome.refusal ?? '{}');
        return file;
      })(),
    );
    expect(error?.message).toContain('stopped moving toward it');
  }, 60_000);

  /*
   * The other half: memory that is being returned is worth waiting for. Here
   * the slice gives back a quarter gigabyte every quarter second, well inside the
   * three-second stall (the shell counts whole seconds, and a loaded node samples late), until
   * the floor is met after six seconds; the command is admitted although it spent longer short
   * than one stall period.
   */
  test('a floor the node keeps approaching is waited for and admitted', async () => {
    const root = await bench();
    const available = await memAvailableBytes();
    const step = 512 * 1024 * 1024;
    const outcome = await runGuard({
      root,
      minimumAvailableBytes: available + 24 * step,
      waitSeconds: 120,
      stallSeconds: 3,
      commandLabel: 'bun run build',
      during: async ({ memoryStat, exited }) => {
        let done = false;
        void exited.then(() => {
          done = true;
        });
        for (let returned = 1; returned <= 80 && !done; returned += 1) {
          // sleeps: paces the memory samples the guard reads; the guard measures a clock.
          await Bun.sleep(250);
          if (done) break;
          await writeFile(memoryStat, `anon ${returned * step}\nfile 0\n`);
        }
      },
    });
    expect(outcome.refusal).toBeNull();
    expect(outcome.exitCode).toBe(0);
  }, 60_000);

  test('a slot freed after the queue deadline cannot admit the suspended waiter', async () => {
    const root = await bench();
    const locks = path.join(root, 'locks');
    await mkdir(locks, { recursive: true });
    const holder = spawnUnderTest([
      '/usr/bin/flock',
      path.join(locks, 'bench-0.lock'),
      '/bin/sh',
      '-c',
      'printf "held\n"; exec /bin/sleep 30',
    ]);
    try {
      const reader = holder.stdout.getReader();
      const { value } = await reader.read();
      reader.releaseLock();
      expect(new TextDecoder().decode(value)).toBe('held\n');
      const outcome = await runGuard({
        root,
        minimumAvailableBytes: 1024 * 1024,
        waitSeconds: 1,
        commandLabel: 'bun run build',
        during: async ({ pid, turnFile }) => {
          await until(async () => {
            const file = Bun.file(turnFile);
            return (await file.exists()) && (await file.text()).includes('"waiting"');
          });
          process.kill(pid, 'SIGSTOP');
          try {
            await until(async () => {
              const record = await readFile(`/proc/${pid}/stat`, 'utf8');
              return record.slice(record.lastIndexOf(') ') + 2).startsWith('T ');
            });
            // sleeps: the lock holder is only allowed to leave once the one-second window has passed.
            await Bun.sleep(1_050);
            await stopProcessGroup(holder);
          } finally {
            process.kill(pid, 'SIGCONT');
          }
        },
      });
      expect(outcome.exitCode).toBe(75);
      expect(JSON.parse(outcome.refusal ?? '{}')).toMatchObject({
        reason: 'queue-timeout',
        constraint: 'capacity',
      });
      expect(await Bun.file(path.join(locks, 'turn')).text()).not.toContain('"admitted"');
    } finally {
      await stopProcessGroup(holder);
    }
  }, 60_000);

  test('a queued guard reports every change of constraint and advances the wave only once', async () => {
    const root = await bench();
    const slot = path.join(root, 'locks', 'bench-0.lock');
    const notices: BuildAdmissionNotice[] = [];
    let turns = 0;
    const progress = new BuildAdmissionProgress(path.join(root, 'locks', 'turn'), () => {
      turns += 1;
    });
    progress.observe((notice) => notices.push(notice));
    const waitFor = async (reason: BuildWaitReason, count: number) => {
      await until(
        async () => {
          await progress.read();
          return notices.length >= count;
        },
        5_000,
        `guard's ${count}th wait`,
      );
      expect(notices[count - 1]).toEqual({ status: 'waiting', reason });
    };
    // Only the reported counter changes. The fixture never allocates the memory it describes.
    const floor = 2 ** 52;
    const outcome = await runGuard({
      root,
      minimumAvailableBytes: floor,
      waitSeconds: 30,
      commandLabel: 'mixed constraints',
      during: async ({ memoryStat }) => {
        await waitFor('serving-headroom', 1);
        expect(
          (await runProcess(['/usr/bin/flock', '-n', slot, '/bin/true'], root)).exitCode,
        ).toBe(0);
        const holder = spawnUnderTest([
          '/usr/bin/flock',
          slot,
          '/bin/sh',
          '-c',
          'echo held; exec /bin/sleep 30',
        ]);
        try {
          const reader = holder.stdout.getReader();
          const { value } = await reader.read();
          reader.releaseLock();
          expect(new TextDecoder().decode(value)).toBe('held\n');
          await writeFile(memoryStat, `anon ${floor}\n`);
          await waitFor('capacity', 2);
          await writeFile(memoryStat, 'anon 0\n');
          await waitFor('serving-headroom', 3);
          await writeFile(memoryStat, `anon ${floor}\n`);
          await waitFor('capacity', 4);
        } finally {
          await stopProcessGroup(holder);
        }
      },
    });
    await progress.read();
    expect(outcome.exitCode).toBe(0);
    expect(notices.map((notice) => notice.status)).toEqual([
      'waiting',
      'waiting',
      'waiting',
      'waiting',
      'admitted',
    ]);
    expect(turns).toBe(1);
  }, 60_000);

  /* Busy slots are not a memory question: the stall never ends that wait early. */
  test('a slot held by another build is waited for the whole window', async () => {
    const root = await bench();
    const locks = path.join(root, 'locks');
    await mkdir(locks, { recursive: true });
    const holder = spawnUnderTest([
      '/usr/bin/flock',
      path.join(locks, 'bench-0.lock'),
      '/bin/sleep',
      '30',
    ]);
    try {
      // sleeps: lets the placed process start before the guard looks for it.
      await Bun.sleep(200);
      const outcome = await runGuard({
        root,
        minimumAvailableBytes: 1024 * 1024,
        waitSeconds: 3,
        stallSeconds: 1,
        commandLabel: 'bun run build',
      });
      expect(outcome.exitCode).toBe(75);
      expect(JSON.parse(outcome.refusal ?? '{}')).toMatchObject({
        reason: 'queue-timeout',
        constraint: 'capacity',
      });
      /* Past any stall period, so only the window could have ended it. */
      expect(outcome.elapsedMs).toBeGreaterThanOrEqual(2_000);
    } finally {
      await stopProcessGroup(holder);
    }
  }, 60_000);

  /* The negative control: nothing there, and nothing invented from it. */
  test('only absence has no refusal; malformed verdict retains its validation failure', async () => {
    const root = await bench();
    expect(await namedAdmissionRefusal(path.join(root, 'missing.json'))).toBeNull();
    const partial = path.join(root, 'partial.json');
    await writeFile(partial, JSON.stringify({ requiredMb: 1 }));
    await expect(namedAdmissionRefusal(partial)).rejects.toThrow();
  });
});

/**
 * The label is interpolated into JSON by a shell program, so what it may
 * contain is part of the receipt's correctness rather than a matter of taste.
 */
describe('the address a receipt carries', () => {
  test('an ordinary command line survives unchanged', () => {
    expect(buildCommandLabel({ command: 'bun', args: ['run', 'build:frontend'] })).toBe(
      'bun run build:frontend',
    );
  });

  test('a quote or a backslash cannot break the line it is written into', () => {
    const label = buildCommandLabel({
      command: 'bun',
      args: ['-e', 'console.log("x")', 'C:\\path'],
    });
    expect(label).not.toContain('"');
    expect(label).not.toContain('\\');
    expect(() => JSON.parse(`{"commandLabel":"${label}"}`)).not.toThrow();
  });

  test('a long command line is cut and says that it was', () => {
    const label = buildCommandLabel({ command: 'bun', args: ['a'.repeat(500)] });
    expect(label.length).toBeLessThanOrEqual(120);
    expect(label.endsWith('…')).toBe(true);
  });
});
