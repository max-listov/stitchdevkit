import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { type CommandSpec, commandText, runFiniteCommand } from '../src/command.ts';
import { readTextOrNull } from '../src/fs-presence.ts';

const tempRoot = temporaryRoots();

const ENTRY = path.join(import.meta.dir, 'fixtures/terminal-command-entry.ts');

const BASE = {
  environment: 'ambient',
  timeoutMs: 10_000,
} satisfies Partial<CommandSpec>;

/** The process group of `pid`, as the system reports it. */
async function groupOf(pid: number): Promise<number> {
  const probe = await runFiniteCommand({
    ...BASE,
    argv: ['/bin/ps', '-o', 'pgid=', '-p', String(pid)],
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 256 } },
  });
  return Number(commandText(probe, 'stdout', { trim: true }));
}

/** The terminal-command entry run with its three descriptors piped, so a test sees what reaches them. */
function wrapper(command: string[], options: { detached: boolean }) {
  return spawnUnderTest([process.execPath, ENTRY, ...command], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    detached: options.detached,
  });
}

function waitForSignalMarker(file: string, marker: string, timeoutMs?: number) {
  return until(
    async () => (await readTextOrNull(file))?.trim() === marker,
    timeoutMs,
    `${path.basename(file)} contains ${marker}`,
  );
}

describe('inherited stdio', () => {
  test('the command writes to the descriptors of its caller, and nothing passes through the runner', async () => {
    const child = wrapper(
      ['/bin/sh', '-c', 'echo to-stdout; echo to-stderr >&2; exit 7'],
      {
        detached: false,
      },
    );
    const { stdout, stderr, exitCode: status } = await collectProcess(child);
    expect(stdout).toBe('to-stdout\n');
    expect(stderr).toBe('to-stderr\n');
    expect(status).toBe(7);

    // Negative control: the same command behind pipes lands in the outcome, not on the caller.
    const piped = await runFiniteCommand({
      ...BASE,
      argv: ['/bin/sh', '-c', 'echo to-stdout'],
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 256 } },
    });
    expect(commandText(piped, 'stdout', { trim: true })).toBe('to-stdout');
  });

  test('the command reads the stdin of its caller', async () => {
    const child = wrapper(['/bin/cat'], { detached: false });
    child.stdin.write('typed by the operator\n');
    await child.stdin.end();
    expect(await streamText(child.stdout)).toBe('typed by the operator\n');
    expect(await child.exited).toBe(0);
  });

  test('an inherited-output command in a group of its own states what it leaves behind', async () => {
    const outcome = await runFiniteCommand({
      ...BASE,
      argv: ['/bin/sh', '-c', 'exit 3'],
      descendants: 'terminate-after-leader',
      output: 'inherit',
    });
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stdout.byteLength).toBe(0);
    expect(outcome.stderr.byteLength).toBe(0);
  });
});

describe('the caller group', () => {
  test('a signal marker is ready only after its contents have been written', async () => {
    const root = await tempRoot('caller-group-');
    const reached = path.join(root, 'reached');
    const wait = () => waitForSignalMarker(reached, 'interrupted', 20);
    await expect(wait()).rejects.toThrow('reached contains interrupted');
    await writeFile(reached, '');
    await expect(wait()).rejects.toThrow('reached contains interrupted');
    await writeFile(reached, 'interrupted\n');
    await wait();
  });

  test('the command stays in the group of its caller; without the choice it leads a group of its own', async () => {
    const root = await tempRoot('caller-group-');
    const file = path.join(root, 'group');
    const inCaller = await runFiniteCommand({
      ...BASE,
      argv: ['/bin/sh', '-c', `ps -o pgid= -p $$ > '${file}'`],
      group: 'caller',
      output: 'inherit',
    });
    expect(inCaller.exitCode).toBe(0);
    const callerGroup = await groupOf(process.pid);
    expect(Number((await readFile(file, 'utf8')).trim())).toBe(callerGroup);

    const ownFile = path.join(root, 'own-group');
    await runFiniteCommand({
      ...BASE,
      argv: ['/bin/sh', '-c', `ps -o pgid= -p $$ > '${ownFile}'`],
      descendants: 'terminate-after-leader',
      output: 'inherit',
    });
    const ownGroup = Number((await readFile(ownFile, 'utf8')).trim());
    expect(ownGroup).toBeGreaterThan(1);
    expect(ownGroup).not.toBe(callerGroup);
  });

  test('a signal sent to the group of the caller reaches the command', async () => {
    const root = await tempRoot('caller-group-');
    const ready = path.join(root, 'ready');
    const reached = path.join(root, 'reached');
    // A group of its own for the wrapper stands in for the terminal's foreground group.
    const child = wrapper(
      [
        '/bin/sh',
        '-c',
        `trap 'echo interrupted > '${reached}'; exit 0' INT; sleep 30 & echo up > '${ready}'; wait`,
      ],
      { detached: true },
    );
    try {
      await waitForSignalMarker(ready, 'up');
      process.kill(-child.pid, 'SIGINT');
      await child.exited;
      await waitForSignalMarker(reached, 'interrupted');
    } finally {
      await stopProcessGroup(child);
    }
  });

  test('a SIGTERM to the caller stops the leader of the command', async () => {
    const root = await tempRoot('caller-group-');
    const ready = path.join(root, 'ready');
    const reached = path.join(root, 'reached');
    const child = wrapper(
      [
        '/bin/sh',
        '-c',
        `trap 'kill $!; echo terminated > '${reached}'; exit 0' TERM; sleep 30 & echo up > '${ready}'; wait`,
      ],
      { detached: false },
    );
    await waitForSignalMarker(ready, 'up');
    child.kill('SIGTERM');
    const status = await child.exited;
    expect(await streamText(child.stderr)).toBe('terminal-command-caller-terminated\n');
    expect(status).toBe(70);
    await waitForSignalMarker(reached, 'terminated');
  });
});

describe('refused combinations', () => {
  test('descendants is not declared in the caller group: the type and the run refuse it', async () => {
    const refused = runFiniteCommand({
      ...BASE,
      argv: ['/bin/true'],
      group: 'caller',
      output: 'inherit',
      // @ts-expect-error a command in the caller's group has no descendants to state
      descendants: 'terminate-after-leader',
    });
    await expect(refused).rejects.toThrow('command-descendants-refused-in-caller-group');
  });

  test('a group stop is not available in the caller group: the type and the run refuse it', async () => {
    // @ts-expect-error a signal to the group would reach the caller
    const refused = runFiniteCommand({
      ...BASE,
      argv: ['/bin/true'],
      group: 'caller',
      output: 'inherit',
      stop: { target: 'group', graceMs: 100 },
    });
    await expect(refused).rejects.toThrow();
  });

  test('a leader stop is available in the caller group', async () => {
    const outcome = await runFiniteCommand({
      ...BASE,
      argv: ['/bin/true'],
      group: 'caller',
      output: 'inherit',
      stop: { target: 'leader', graceMs: 100 },
    });
    expect(outcome.exitCode).toBe(0);
  });

  test('inherited output takes no stdin and no drain bound: the type and the run refuse both', async () => {
    // @ts-expect-error the command reads the caller's stdin, not bytes handed to it
    const withStdin = runFiniteCommand({
      ...BASE,
      argv: ['/bin/true'],
      group: 'caller',
      output: 'inherit',
      stdin: new Uint8Array(1),
    });
    await expect(withStdin).rejects.toThrow('command-inherited-output-refuses-stdin');
    // @ts-expect-error no pipe is read, so there is nothing to drain
    const withDrain = runFiniteCommand({
      ...BASE,
      argv: ['/bin/true'],
      group: 'caller',
      output: 'inherit',
      drainTimeoutMs: 100,
    });
    await expect(withDrain).rejects.toThrow(
      'command-inherited-output-refuses-drain-bound',
    );
  });

  test('the caller group does not waive the rest of the spec: a command still needs a deadline', async () => {
    const { timeoutMs: _deadline, ...withoutDeadline } = BASE;
    await expect(
      runFiniteCommand({
        ...withoutDeadline,
        argv: ['/bin/true'],
        group: 'caller',
        output: 'inherit',
      }),
    ).rejects.toThrow('command-deadline-undeclared');
  });
});
