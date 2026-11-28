import { expect, test } from 'bun:test';
import { closeSync, constants, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  requireProcessSync,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
} from '../src/engine/command.ts';

const tempRoot = temporaryRoots();

function pausedOperatorPipe(file: string) {
  requireProcessSync(['mkfifo', file], process.cwd());
  const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const writer = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
    return {
      writer,
      close() {
        try {
          closeSync(writer);
        } finally {
          closeSync(reader);
        }
      },
    };
  } catch (error) {
    closeSync(reader);
    throw error;
  }
}

test('bounded engine command preserves native result/stdin and rejects malformed limits before spawn', async () => {
  const result = await runStageCommand({
    command: process.execPath,
    args: [
      '-e',
      "console.log(await new Response(Bun.stdin.stream()).text()); console.error('reason'); process.exitCode=7",
    ],
    cwd: '/',
    stdin: 'input',
    timeoutMs: 1000,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1000 }, exit: 'judge' },
  });
  expect(result).toEqual({ exitCode: 7, stdout: 'input', stderr: 'reason' });
  await expect(
    runStageCommand({
      command: '/must-not-spawn',
      args: [],
      cwd: '/',
      timeoutMs: 0,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1000 }, exit: 'judge' },
    }),
  ).rejects.toThrow('timeout-budget-invalid');
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(
    runStageCommand({
      command: '/must-not-spawn',
      args: [],
      cwd: '/',
      signal: cancelled.signal,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1000 }, exit: 'judge' },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

test('an explicit undefined environment value remains absent after ambient resolution', async () => {
  const result = await runStageCommand({
    command: process.execPath,
    args: ['-e', "console.log(process.env.PATH === undefined ? 'absent' : 'inherited')"],
    cwd: '/',
    env: { PATH: undefined },
    descendants: 'terminate-after-leader',
    timeoutMs: 10_000,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  expect(result.stdout).toBe('absent');
});

test('the engine refuses invalid output budgets before any child effect', async () => {
  const root = await tempRoot('engine-invalid-budget-');
  const sentinel = path.join(root, 'spawned');
  for (const maxOutputBytes of [0, -1, Infinity, 1.5])
    await expect(
      runStageCommand({
        command: process.execPath,
        args: ['-e', 'await Bun.write(process.argv[1], "spawned")', sentinel],
        cwd: '/',
        maxOutputBytes,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    ).rejects.toThrow('command-output-budget-invalid');
  expect(await Bun.file(sentinel).exists()).toBe(false);
});

test('bounded output terminates an output bomb and timeout kills a resistant process group', async () => {
  await expect(
    runStageCommand({
      command: process.execPath,
      args: ['-e', "setInterval(()=>console.log('x'.repeat(10000)),1)"],
      cwd: '/',
      timeoutMs: 1000,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1000 }, exit: 'judge' },
    }),
  ).rejects.toThrow('output-budget-exceeded');
  const root = await tempRoot('command-bounds-');
  const counter = path.join(root, 'counter');
  const writer = `import {writeFileSync} from 'node:fs';process.on('SIGTERM',()=>{});let count=0;setInterval(()=>writeFileSync(${JSON.stringify(counter)},String(++count)),10);`;
  const parent = `Bun.spawn([process.execPath,'-e',${JSON.stringify(writer)}],{stdout:'inherit',stderr:'inherit'});setInterval(()=>{},60000);`;
  await expect(
    runStageCommand({
      command: process.execPath,
      args: ['-e', parent],
      cwd: '/',
      timeoutMs: 250,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1000 }, exit: 'judge' },
    }),
  ).rejects.toThrow('command-timeout-exceeded');
  const before = await readFile(counter, 'utf8');
  // sleeps: a quiet window: a command stopped by its bound must not keep running.
  await Bun.sleep(80);
  expect(await readFile(counter, 'utf8')).toBe(before);
}, 5000);

test('signal-only engine execution preserves unbounded streaming, native failure output and redacted stage logging', async () => {
  const fixture = path.join(import.meta.dir, 'fixtures/signal-only-command.ts');
  const call = async (...args: string[]) => {
    const { exitCode, stdout, stderr } = await runProcess(
      [process.execPath, fixture, ...args],
      process.cwd(),
      { exact: true },
    );
    return { exitCode, stdout, stderr };
  };
  const large = await call('large');
  expect(large.exitCode).toBe(0);
  expect(large.stdout.endsWith('x'.repeat(2 * 1024 * 1024))).toBe(true);
  const failure = await call('failure');
  expect(failure.exitCode).toBe(17);
  expect(failure.stderr).toContain('Command failed (17)');
  expect(failure.stderr).toContain('native-failure');
  const root = await tempRoot('signal-stage-');
  const logFile = path.join(root, 'stage.jsonl');
  expect((await call('stage', logFile)).exitCode).toBe(0);
  const log = await readFile(logFile, 'utf8');
  expect(log).toContain('output [redacted]');
  expect(log).toContain('reason');
  expect(log).not.toContain('fixture-secret');
}, 10000);

test('signal-only and explicitly bounded engine forwarding settle cancellation while the actual Node operator pipe stays paused', async () => {
  const root = await tempRoot('operator-pipe-cancel-');
  for (const mode of ['blocked-signal', 'blocked-bounded', 'blocked-announcement']) {
    const directory = path.join(root, mode);
    await Bun.write(path.join(directory, 'placeholder'), 'owned');
    /* The held FIFO reader never reads; stdout has no automatic Bun reader. */
    const pipe = pausedOperatorPipe(path.join(directory, 'operator-output'));
    try {
      const child = spawnUnderTest(
        [
          process.execPath,
          path.join(import.meta.dir, 'fixtures/signal-only-command.ts'),
          mode,
          directory,
        ],
        { stdin: 'ignore', stdout: pipe.writer, stderr: 'pipe' },
      );
      const errors = streamText(child.stderr);
      try {
        await until(
          () => Bun.file(path.join(directory, 'pipe-full')).exists(),
          3_000,
          'native blocked-forwarder did not start',
        );
        expect(await Bun.file(path.join(directory, 'pipe-full')).text()).toBe(
          'kernel-EAGAIN',
        );
        expect(await Bun.file(path.join(directory, 'native-started')).exists()).toBe(
          mode !== 'blocked-announcement',
        );
        expect(await Bun.file(path.join(directory, 'result')).exists()).toBe(false);
        await Bun.write(path.join(directory, 'cancel'), 'cancel');
        await until(
          () => Bun.file(path.join(directory, 'result')).exists(),
          4_500,
          'blocked forwarding ignored cancellation',
        );
        expect(await Bun.file(path.join(directory, 'result')).text()).toBe('cancelled');
        expect(await Bun.file(path.join(directory, 'native-started')).exists()).toBe(
          mode !== 'blocked-announcement',
        );
      } finally {
        await stopProcessGroup(child);
        await errors;
      }
    } finally {
      pipe.close();
    }
  }
}, 10000);
