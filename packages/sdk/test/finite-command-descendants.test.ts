import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  type CommandDescendants,
  type CommandSpec,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../src/command.ts';

const tempRoot = temporaryRoots();

const BASE = {
  environment: 'ambient',
  output: { capture: { maxBytes: 4096 } },
  timeoutMs: 10_000,
} satisfies Partial<CommandSpec>;

/** A helper in the leader's group that writes its pid, then outlives the leader if allowed. */
async function startHelper(descendants: CommandDescendants) {
  const scratch = await tempRoot('finite-command-');
  const pidFile = path.join(scratch, 'helper.pid');
  const outcome = await runFiniteCommand({
    ...BASE,
    descendants,
    argv: [
      '/bin/sh',
      '-c',
      `sleep 30 >/dev/null 2>&1 </dev/null & echo $! > '${pidFile}'; exit 0`,
    ],
  });
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  return { outcome, pid };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a helper in the command group is stopped with the leader unless the caller leaves it', async () => {
  const stopped = await startHelper('terminate-after-leader');
  expect(stopped.outcome.descendantsStopped).toBeTrue();
  expect(alive(stopped.pid)).toBeFalse();

  const left = await startHelper({ leave: 'a helper that serves the next command' });
  try {
    expect(left.outcome.descendantsStopped).toBeFalse();
    expect(alive(left.pid)).toBeTrue();
  } finally {
    process.kill(left.pid, 'SIGKILL');
  }
});

test('a command that does not declare what it leaves behind is refused before it starts', async () => {
  // The type refuses it, and a caller that bypasses the type (JSON from a manifest) is refused at run time.
  // @ts-expect-error descendants is required
  const undeclared = runFiniteCommand({ ...BASE, argv: ['/bin/true'] });
  await expect(undeclared).rejects.toThrow('command-descendants-undeclared');
  await expect(
    runFiniteCommand({ ...BASE, argv: ['/bin/true'], descendants: { leave: ' ' } }),
  ).rejects.toThrow('command-descendants-undeclared');
});

test('a command without a deadline or a signal is refused', async () => {
  const { timeoutMs: _deadline, ...withoutDeadline } = BASE;
  await expect(
    runFiniteCommand({
      ...withoutDeadline,
      argv: ['/bin/true'],
      descendants: 'terminate-after-leader',
    }),
  ).rejects.toThrow('command-deadline-undeclared');
});

test('a signal death is named, never read as an exit code', async () => {
  const outcome = await runFiniteCommand({
    ...BASE,
    descendants: 'terminate-after-leader',
    argv: ['/bin/sh', '-c', 'kill -TERM $$'],
  });
  expect(outcome.exitCode).toBeNull();
  expect(() => requireExitZero(outcome, 'self-terminating shell')).toThrow(
    'terminated by SIGTERM',
  );
  const ok = await runFiniteCommand({
    ...BASE,
    descendants: 'terminate-after-leader',
    argv: ['/bin/sh', '-c', 'echo " out "'],
  });
  expect(commandText(ok, 'stdout', { trim: true })).toBe('out');
  expect(commandText(ok, 'stdout', { trim: false })).toBe(' out \n');
});
