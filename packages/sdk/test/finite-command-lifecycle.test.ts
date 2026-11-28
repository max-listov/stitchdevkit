import { expect, test } from 'bun:test';
import { NativeCommandError } from 'stitchkit/process';
import { type CommandSpec, runFiniteCommand, signalExitStatus } from '../src/command.ts';
import { overranCommandBound } from '../src/command-error.ts';

const BASE = {
  environment: 'ambient',
  descendants: { leave: 'the fixture holds a pipe after its leader exits' },
  output: { capture: { maxBytes: 4096 } },
} satisfies Partial<CommandSpec>;

/** A leader that exits at once while a holder in a session of its own keeps the output pipes open. */
const PIPE_HOLDER: [string, ...string[]] = ['/bin/sh', '-c', 'setsid sleep 3 & exit 0'];

test('the pid of the leader is handed over once, while the command still runs', async () => {
  const pids: number[] = [];
  let aliveAtStart = false;
  const outcome = await runFiniteCommand({
    ...BASE,
    argv: ['/bin/sh', '-c', 'sleep 0.2'],
    timeoutMs: 10_000,
    onLeaderStarted: ({ pid }) => {
      pids.push(pid);
      process.kill(pid, 0);
      aliveAtStart = true;
    },
  });
  expect(outcome.exitCode).toBe(0);
  expect(pids).toHaveLength(1);
  expect(aliveAtStart).toBeTrue();
});

test('a throw in onLeaderStarted stops the command with that error', async () => {
  const refusal = new Error('lease-record-refused');
  await expect(
    runFiniteCommand({
      ...BASE,
      argv: ['/bin/sh', '-c', 'sleep 30'],
      timeoutMs: 10_000,
      onLeaderStarted: () => {
        throw refusal;
      },
    }),
  ).rejects.toBe(refusal);
});

test('drainTimeoutMs ends a command whose pipes a holder keeps open; without it the deadline does', async () => {
  const bounded = await runFiniteCommand({
    ...BASE,
    argv: PIPE_HOLDER,
    timeoutMs: 10_000,
    drainTimeoutMs: 300,
  }).catch((error: unknown) => error);
  expect(bounded).toBeInstanceOf(NativeCommandError);
  if (!(bounded instanceof NativeCommandError)) throw bounded;
  expect(bounded.code).toBe('COMMAND_CLEANUP');

  const unbounded = await runFiniteCommand({
    ...BASE,
    argv: PIPE_HOLDER,
    timeoutMs: 700,
  }).catch((error: unknown) => error);
  expect(overranCommandBound(unbounded, 'timeout')).toBeTrue();
});

test('a signal death maps to the shell status of that signal', () => {
  expect(signalExitStatus('SIGTERM')).toBe(143);
  expect(signalExitStatus('SIGKILL')).toBe(137);
});
