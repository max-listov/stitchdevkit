import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { collectProcess, spawnUnderTest } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { ambientEnvironmentWithoutInspector } from '../src/command.ts';
import { runTerminalCommand } from '../src/terminal-command.ts';
import {
  normalizeWaveSteps,
  runParallelWaves,
  WAVE_CONCURRENCY_ENV,
  type WaveStepSpec,
} from '../src/wave-runner.ts';

const tempRoot = temporaryRoots();
const RUNTIME = process.execPath;
const UNTIL_MODULE = new URL('../../../test/fixtures/until.ts', import.meta.url).pathname;
const WAVE_RUNNER_MODULE = new URL('../src/wave-runner.ts', import.meta.url).pathname;
const TERMINAL_COMMAND_MODULE = new URL('../src/terminal-command.ts', import.meta.url)
  .pathname;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function singleRunner(step: WaveStepSpec, signal?: AbortSignal): Promise<number> {
  return runTerminalCommand({
    argv: step.argv,
    ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
    environment: step.environment,
    ...(signal === undefined ? {} : { signal }),
  });
}

describe('wave-runner', () => {
  test('normalizeWaveSteps maps sparse ascending waves to contiguous 1..W while preserving declaration order', () => {
    const normalized = normalizeWaveSteps([
      { name: 'a', wave: 1 },
      { name: 'b', wave: 1 },
      { name: 'c', wave: 5 },
      { name: 'd', wave: 5 },
      { name: 'e', wave: 12 },
    ]);
    expect(normalized.map((entry) => [entry.step.name, entry.wave])).toEqual([
      ['a', 1],
      ['b', 1],
      ['c', 2],
      ['d', 2],
      ['e', 3],
    ]);

    const sequential = normalizeWaveSteps([{ name: 'first' }, { name: 'second' }]);
    expect(sequential.map((entry) => [entry.step.name, entry.wave])).toEqual([
      ['first', 1],
      ['second', 2],
    ]);
  });

  test('multi-step wave runs steps concurrently with DEVKIT_WAVE_CONCURRENCY and starts next wave only after all finish', async () => {
    const dir = await tempRoot('wave-overlap-');
    const aStarted = path.join(dir, 'a.started');
    const bStarted = path.join(dir, 'b.started');
    const aDone = path.join(dir, 'a.done');
    const bDone = path.join(dir, 'b.done');
    const seenEnv = path.join(dir, 'seen-env.json');

    const stepScript = async (
      name: string,
      ownStart: string,
      peerStart: string,
      ownDone: string,
    ) => {
      const file = path.join(dir, `${name}.ts`);
      await writeFile(
        file,
        `import { until } from ${JSON.stringify(UNTIL_MODULE)};
await Bun.write(${JSON.stringify(ownStart)}, Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? '');
await until(() => Bun.file(${JSON.stringify(peerStart)}).exists(), 15_000);
await Bun.write(${JSON.stringify(ownDone)}, 'done');
`,
      );
      return file;
    };

    const aScript = await stepScript('a', aStarted, bStarted, aDone);
    const bScript = await stepScript('b', bStarted, aStarted, bDone);
    const cScript = path.join(dir, 'c.ts');
    await writeFile(
      cScript,
      `const bothDone = (await Bun.file(${JSON.stringify(aDone)}).exists()) && (await Bun.file(${JSON.stringify(bDone)}).exists());
if (!bothDone) process.exit(4);
await Bun.write(${JSON.stringify(seenEnv)}, JSON.stringify({ waveEnv: Bun.env[${JSON.stringify(WAVE_CONCURRENCY_ENV)}] ?? null }));
`,
    );

    const env = ambientEnvironmentWithoutInspector({ [WAVE_CONCURRENCY_ENV]: undefined });
    const events: string[] = [];
    const result = await runParallelWaves({
      steps: [
        { name: 'step-a', argv: [RUNTIME, aScript], environment: env, wave: 1 },
        { name: 'step-b', argv: [RUNTIME, bScript], environment: env, wave: 1 },
        { name: 'step-c', argv: [RUNTIME, cScript], environment: env, wave: 5 },
      ],
      runSingleStep: singleRunner,
      writeOutput: () => {},
      onStepFinish: (step, outcome) => {
        events.push(`${step.name}:${outcome}`);
      },
    });
    expect(result).toEqual({ ok: true });
    expect(await readFile(aStarted, 'utf8')).toBe('2');
    expect(await readFile(bStarted, 'utf8')).toBe('2');
    expect(JSON.parse(await readFile(seenEnv, 'utf8'))).toEqual({ waveEnv: null });
    expect(events).toContain('step-a:passed');
    expect(events).toContain('step-b:passed');
    expect(events.at(-1)).toBe('step-c:passed');
  }, 30_000);

  test('enforces maxConcurrency bound and propagates effective concurrency in DEVKIT_WAVE_CONCURRENCY', async () => {
    let active = 0;
    let peak = 0;
    const seenConcurrency: string[] = [];
    const env = ambientEnvironmentWithoutInspector();
    const result = await runParallelWaves({
      maxConcurrency: 2,
      steps: ['s1', 's2', 's3', 's4'].map((name) => ({
        name,
        argv: [RUNTIME, '-e', 'process.exit(0)'],
        environment: env,
        wave: 1,
      })),
      runSingleStep: singleRunner,
      executeParallelStep: async (_step, stepEnv) => {
        active += 1;
        if (active > peak) peak = active;
        if (stepEnv !== 'ambient') {
          seenConcurrency.push(stepEnv.declared[WAVE_CONCURRENCY_ENV] ?? '');
        }
        // sleeps: deliberate brief overlap window to prove maxConcurrency caps concurrent slots at 2.
        await Bun.sleep(40);
        active -= 1;
        return 0;
      },
    });
    expect(result).toEqual({ ok: true });
    expect(peak).toBe(2);
    expect(seenConcurrency).toEqual(['2', '2', '2', '2']);
  }, 30_000);

  test('prefixes streamed stdout and stderr lines, handles CRLF and caps incomplete lines at 64 KiB', async () => {
    const dir = await tempRoot('wave-stream-');
    const longChunk = 'x'.repeat(70 * 1024);
    const p1 = path.join(dir, 'p1.ts');
    const p2 = path.join(dir, 'p2.ts');
    await writeFile(
      p1,
      `process.stdout.write("alpha\\r\\nbeta");
process.stderr.write("err-one\\n");
`,
    );
    await writeFile(p2, `process.stdout.write(${JSON.stringify(longChunk)});\n`);

    const chunks: Array<{ channel: string; text: string }> = [];
    const env = ambientEnvironmentWithoutInspector();
    const result = await runParallelWaves({
      steps: [
        { name: 'one', argv: [RUNTIME, p1], environment: env, wave: 1 },
        { name: 'two', argv: [RUNTIME, p2], environment: env, wave: 1 },
      ],
      runSingleStep: singleRunner,
      writeOutput: (channel, text) => {
        chunks.push({ channel, text });
      },
    });
    expect(result).toEqual({ ok: true });
    const oneOut = chunks
      .filter((entry) => entry.channel === 'stdout' && entry.text.startsWith('[one] '))
      .map((entry) => entry.text);
    const oneErr = chunks
      .filter((entry) => entry.channel === 'stderr' && entry.text.startsWith('[one] '))
      .map((entry) => entry.text);
    const twoOut = chunks
      .filter((entry) => entry.channel === 'stdout' && entry.text.startsWith('[two] '))
      .map((entry) => entry.text);
    expect(oneOut).toEqual(['[one] alpha\n', '[one] beta\n']);
    expect(oneErr).toEqual(['[one] err-one\n']);
    expect(twoOut.length).toBe(2);
    expect(Buffer.byteLength(twoOut[0] ?? '', 'utf8')).toBeLessThanOrEqual(
      64 * 1024 + '[two] \n'.length,
    );
    expect(twoOut.map((line) => line.slice('[two] '.length, -1)).join('')).toBe(
      longChunk,
    );
  }, 30_000);

  test('fail-fast cancels sibling process groups without orphans, marks cancelled siblings skipped and skips later waves', async () => {
    const dir = await tempRoot('wave-fail-fast-');
    const childPidFile = path.join(dir, 'grandchild.pid');
    const slowScript = path.join(dir, 'slow.ts');
    const failScript = path.join(dir, 'fail.ts');
    const neverFile = path.join(dir, 'never-ran');

    await writeFile(
      slowScript,
      `const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
await Bun.write(${JSON.stringify(childPidFile)}, String(child.pid));
await child.exited;
`,
    );
    await writeFile(
      failScript,
      `import { until } from ${JSON.stringify(UNTIL_MODULE)};
await until(() => Bun.file(${JSON.stringify(childPidFile)}).exists(), 15_000);
process.exit(7);
`,
    );

    const env = ambientEnvironmentWithoutInspector();
    const outcomes = new Map<string, string>();
    const started: string[] = [];
    const result = await runParallelWaves({
      maxConcurrency: 2,
      steps: [
        { name: 'slow-sibling', argv: [RUNTIME, slowScript], environment: env, wave: 1 },
        { name: 'fast-fail', argv: [RUNTIME, failScript], environment: env, wave: 1 },
        {
          name: 'queued-step',
          argv: [RUNTIME, '-e', `await Bun.write(${JSON.stringify(neverFile)}, '1')`],
          environment: env,
          wave: 1,
        },
        {
          name: 'wave-two',
          argv: [RUNTIME, '-e', `await Bun.write(${JSON.stringify(neverFile)}, '2')`],
          environment: env,
          wave: 2,
        },
      ],
      runSingleStep: singleRunner,
      writeOutput: () => {},
      onStepStart: (step) => {
        started.push(step.name);
      },
      onStepFinish: (step, outcome) => {
        outcomes.set(step.name, outcome);
      },
    });
    expect(result).toEqual({
      ok: false,
      firstFailure: { name: 'fast-fail', exitCode: 7 },
      failedSteps: [{ name: 'fast-fail', exitCode: 7 }],
    });
    expect(outcomes.get('fast-fail')).toBe('failed');
    expect(outcomes.get('slow-sibling')).toBe('skipped');
    expect(started).not.toContain('queued-step');
    expect(started).not.toContain('wave-two');
    expect(await Bun.file(neverFile).exists()).toBe(false);

    const grandchildPid = Number((await readFile(childPidFile, 'utf8')).trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    await until(() => !isPidAlive(grandchildPid), 5_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  }, 30_000);

  test('returns deterministic first failure in declaration order when multiple steps fail in one wave', async () => {
    const env = ambientEnvironmentWithoutInspector();
    const result = await runParallelWaves({
      maxConcurrency: 2,
      steps: [
        { name: 'first-declared', argv: [RUNTIME, '-e', '0'], environment: env, wave: 1 },
        {
          name: 'second-declared',
          argv: [RUNTIME, '-e', '0'],
          environment: env,
          wave: 1,
        },
      ],
      runSingleStep: singleRunner,
      executeParallelStep: async (step) => {
        if (step.name === 'first-declared') {
          // sleeps: ensure second-declared resolves slightly earlier while first-declared still fails cleanly.
          await Bun.sleep(25);
          return 4;
        }
        return 9;
      },
    });
    expect(result).toEqual({
      ok: false,
      firstFailure: { name: 'first-declared', exitCode: 4 },
      failedSteps: [
        { name: 'first-declared', exitCode: 4 },
        { name: 'second-declared', exitCode: 9 },
      ],
    });
  }, 30_000);

  test('external AbortSignal tears down running wave children and removes OS signal listeners', async () => {
    const dir = await tempRoot('wave-abort-');
    const pidFile = path.join(dir, 'pid');
    const hangScript = path.join(dir, 'hang.ts');
    await writeFile(
      hangScript,
      `const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
await child.exited;
`,
    );

    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');
    const controller = new AbortController();
    const env = ambientEnvironmentWithoutInspector();
    const running = runParallelWaves({
      signal: controller.signal,
      steps: [
        { name: 'hang-1', argv: [RUNTIME, hangScript], environment: env, wave: 1 },
        {
          name: 'hang-2',
          argv: [RUNTIME, '-e', 'setInterval(() => {}, 1000)'],
          environment: env,
          wave: 1,
        },
      ],
      runSingleStep: singleRunner,
      writeOutput: () => {},
    });

    await until(() => Bun.file(pidFile).exists(), 15_000);
    const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
    const reason = new Error('caller-cancelled');
    controller.abort(reason);

    await expect(running).rejects.toBe(reason);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    await until(() => !isPidAlive(grandchildPid), 5_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  }, 30_000);

  test('disposable coordinator handles SIGTERM during a parallel wave and kills grandchildren cleanly', async () => {
    const dir = await tempRoot('wave-sigterm-child-');
    const readyFile = path.join(dir, 'grandchild.pid');
    const runnerScript = path.join(dir, 'coord.ts');
    const workerScript = path.join(dir, 'worker.ts');

    await writeFile(
      workerScript,
      `const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], { stdout: 'ignore', stderr: 'ignore' });
await Bun.write(${JSON.stringify(readyFile)}, String(child.pid));
await child.exited;
`,
    );
    await writeFile(
      runnerScript,
      `import { runParallelWaves } from ${JSON.stringify(WAVE_RUNNER_MODULE)};
import { TerminalCommandSignal } from ${JSON.stringify(TERMINAL_COMMAND_MODULE)};
try {
  await runParallelWaves({
    steps: [
      { name: 'w1', argv: [process.execPath, ${JSON.stringify(workerScript)}], environment: 'ambient', wave: 1 },
      { name: 'w2', argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], environment: 'ambient', wave: 1 },
    ],
    runSingleStep: async () => 0,
    writeOutput: () => {},
  });
} catch (error) {
  if (error instanceof TerminalCommandSignal && error.signal === 'SIGTERM') {
    process.exit(143);
  }
  throw error;
}
`,
    );

    const child = spawnUnderTest([RUNTIME, runnerScript], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const collected = collectProcess(child);
    await until(() => Bun.file(readyFile).exists(), 15_000);
    const grandchildPid = Number((await readFile(readyFile, 'utf8')).trim());
    expect(isPidAlive(grandchildPid)).toBe(true);

    child.kill('SIGTERM');
    const result = await collected;
    expect(result.exitCode, result.stderr).toBe(143);
    await until(() => !isPidAlive(grandchildPid), 5_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  }, 30_000);

  test('aborts concurrent wave immediately when signal aborts during skipped onStepFinish and rethrows onStepStart failure', async () => {
    const controller = new AbortController();
    const abortErr = new Error('aborted-during-skip');
    const executed: string[] = [];
    await expect(
      runParallelWaves({
        signal: controller.signal,
        steps: [
          {
            name: 'skip-me',
            argv: [RUNTIME, '-e', 'process.exit(0)'],
            environment: 'ambient',
            wave: 1,
            skip: true,
          },
          {
            name: 'a',
            argv: [RUNTIME, '-e', 'process.exit(0)'],
            environment: 'ambient',
            wave: 1,
          },
          {
            name: 'b',
            argv: [RUNTIME, '-e', 'process.exit(0)'],
            environment: 'ambient',
            wave: 1,
          },
        ],
        runSingleStep: async () => 0,
        executeParallelStep: async (step) => {
          executed.push(step.name);
          return 0;
        },
        onStepFinish: async (step) => {
          if (step.name === 'skip-me') controller.abort(abortErr);
        },
      }),
    ).rejects.toBe(abortErr);
    expect(executed).toEqual([]);

    const startError = new Error('step-start-hook-failed');
    await expect(
      runParallelWaves({
        steps: [
          {
            name: 'a',
            argv: [RUNTIME, '-e', 'process.exit(0)'],
            environment: 'ambient',
            wave: 1,
          },
          {
            name: 'b',
            argv: [RUNTIME, '-e', 'process.exit(0)'],
            environment: 'ambient',
            wave: 1,
          },
        ],
        runSingleStep: async () => 0,
        executeParallelStep: async () => 0,
        onStepStart: async (step) => {
          if (step.name === 'a') throw startError;
        },
      }),
    ).rejects.toBe(startError);
  });
});
