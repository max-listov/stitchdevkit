import { describe, expect, test } from 'bun:test';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { commandText, requireExitZero, runFiniteCommand } from '../src/command.ts';
import {
  CommandBoundError,
  CommandStartError,
  overranCommandBound,
} from '../src/command-error.ts';

const RUNTIME = process.execPath;
const tempRoot = temporaryRoots();

function run(args: string[], overrides: { maxBytes?: number; timeoutMs?: number } = {}) {
  return runFiniteCommand({
    argv: [RUNTIME, ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: overrides.maxBytes ?? 4096 } },
    timeoutMs: overrides.timeoutMs ?? 10_000,
  });
}

const caught = (action: Promise<unknown>) =>
  action.then(
    () => null,
    (error) => error,
  );

describe('a finite command reports how it ended', () => {
  test('both channels and the real nonzero exit come back for the caller to judge', async () => {
    const outcome = await run([
      '-e',
      'console.log(" out "); console.error(" err "); process.exit(7)',
    ]);
    expect(outcome.exitCode).toBe(7);
    expect(commandText(outcome, 'stdout', { trim: true })).toBe('out');
    expect(commandText(outcome, 'stderr', { trim: true })).toBe('err');
  });

  test('a refused exit names the command and carries what it wrote to stderr', async () => {
    const outcome = await run([
      '-e',
      "process.stdout.write('stdout-detail'); process.stderr.write('stderr-detail'); process.exit(3)",
    ]);
    expect(() => requireExitZero(outcome, 'detail probe')).toThrow(
      /Command failed \(3\): detail probe\nstderr-detail/,
    );
  });
});

describe('a finite command that overruns its bound fails with a typed error', () => {
  test('the output budget and the deadline each have their own code, and a message alone is not one', async () => {
    const chatty = await caught(
      run(['-e', 'process.stdout.write("x".repeat(100_000))'], { maxBytes: 100 }),
    );
    expect(chatty).toBeInstanceOf(CommandBoundError);
    expect(overranCommandBound(chatty, 'output-budget')).toBe(true);
    expect(overranCommandBound(chatty, 'timeout')).toBe(false);

    const started = performance.now();
    const slow = await caught(
      run(['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 100 }),
    );
    expect(overranCommandBound(slow, 'timeout')).toBe(true);
    expect(overranCommandBound(slow, 'output-budget')).toBe(false);
    expect(performance.now() - started).toBeLessThan(3000);
    if (!(slow instanceof Error)) throw new Error('the timeout was lost');
    expect(slow.message).toBe('command-timeout-exceeded');
    expect(slow.cause).toBeDefined();

    expect(overranCommandBound(new Error('command-timeout-exceeded'), 'timeout')).toBe(
      false,
    );
  });

  test('an invalid output budget is refused before anything starts', async () => {
    for (const maxBytes of [0, -1, Infinity, 1.5])
      await expect(run(['-e', ''], { maxBytes })).rejects.toThrow(
        'command-output-budget-invalid',
      );
  });
});

describe('a finite command that cannot start', () => {
  test('is a start error naming the executable, not a bound overrun', async () => {
    const probe = absentPath(await tempRoot('finite-absent-'), 'finite-command-probe');
    const missing = await caught(
      runFiniteCommand({
        argv: [probe],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 } },
        timeoutMs: 10_000,
      }),
    );
    expect(missing).toBeInstanceOf(CommandStartError);
    expect(overranCommandBound(missing, 'timeout')).toBe(false);
    if (!(missing instanceof CommandStartError)) throw new Error('not a start error');
    expect(missing.executable).toBe(probe);
    expect(missing.missingDirectory).toBeNull();
  });

  test('a working directory that does not exist is named as such, not as a missing tool', async () => {
    const cwd = absentPath(await tempRoot('finite-absent-cwd-'), 'repository');
    const missing = await caught(
      runFiniteCommand({
        argv: ['git', '--version'],
        cwd,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 } },
        timeoutMs: 10_000,
      }),
    );
    if (!(missing instanceof CommandStartError)) throw new Error('not a start error');
    expect(missing.missingDirectory).toBe(cwd);
    expect(missing.message).toBe(
      `Command working directory does not exist: ${cwd} (starting git)`,
    );
  });
});
