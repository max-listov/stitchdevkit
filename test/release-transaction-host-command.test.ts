import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CommandBoundError, CommandStartError } from 'stitchdevkit';
import {
  createTransactionShell,
  HOST_COMMAND_TIMEOUT_MS,
  type HostCommandInput,
  runHostCommand,
} from '../scripts/release-transaction/host-command.ts';
import {
  combinedOutputTail,
  MAX_RELEASE_LOG_BYTES,
} from '../scripts/release-transaction/io.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('the one door every subprocess of the transaction goes through', () => {
  test('a command that succeeds resolves to its trimmed standard output', async () => {
    const root = await tempRoot('devkit-host-command-');
    expect(
      await runHostCommand({
        argv: ['printf', 'hello\n\n'],
        cwd: root,
        timeoutMs: 10_000,
      }),
    ).toBe('hello');
  });

  test('standard input reaches the command', async () => {
    const root = await tempRoot('devkit-host-command-');
    expect(
      await runHostCommand({
        argv: ['cat'],
        cwd: root,
        timeoutMs: 10_000,
        stdin: 'tag payload\n',
      }),
    ).toBe('tag payload');
  });

  test('the combined output is kept in the log file whether the command succeeds or fails', async () => {
    const root = await tempRoot('devkit-host-command-');
    const logFile = path.join(root, 'log', 'run.log');
    await runHostCommand({
      argv: ['sh', '-c', 'echo to-out; echo to-err >&2'],
      cwd: root,
      timeoutMs: 10_000,
      logFile,
    });
    const kept = await readFile(logFile, 'utf8');
    expect(kept).toContain('to-out');
    expect(kept).toContain('to-err');

    const failedLog = path.join(root, 'log', 'failed.log');
    await expect(
      runHostCommand({
        argv: ['sh', '-c', 'echo before-the-failure; exit 3'],
        cwd: root,
        timeoutMs: 10_000,
        logFile: failedLog,
      }),
    ).rejects.toThrow('sh exited 3: before-the-failure');
    expect(await readFile(failedLog, 'utf8')).toContain('before-the-failure');
  });

  test('standard output survives a standard error longer than the whole log', async () => {
    const root = await tempRoot('devkit-host-command-');
    const logFile = path.join(root, 'loud.log');
    /* 1.5 MiB of standard error around two lines of standard output, as a test runner beside a stage table. */
    await runHostCommand({
      argv: [
        'sh',
        '-c',
        'echo gate-stages-first; yes "(pass) a line a test runner writes for each case" | head -c 1572864 >&2; echo >&2; echo gate-stages-last; echo err-last >&2',
      ],
      cwd: root,
      timeoutMs: 20_000,
      logFile,
    });
    const kept = await readFile(logFile, 'utf8');
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(MAX_RELEASE_LOG_BYTES);
    expect(kept.startsWith('gate-stages-first\ngate-stages-last\n')).toBe(true);
    expect(kept.endsWith('err-last\n')).toBe(true);
  });

  test('two channels that both overflow keep half of the log each, a short one is kept whole', () => {
    const out = `${'o'.repeat(90)}out-end`;
    const err = `${'e'.repeat(90)}err-end`;
    expect(combinedOutputTail(out, err, 40)).toBe(`${out.slice(-20)}${err.slice(-20)}`);
    expect(combinedOutputTail('short', err, 40)).toBe(`short${err.slice(-35)}`);
    expect(combinedOutputTail(out, 'short', 40)).toBe(`${out.slice(-35)}short`);
    expect(combinedOutputTail('a', 'b', 40)).toBe('ab');
  });

  test('a refusal carries the tail of the output with secrets removed', async () => {
    const root = await tempRoot('devkit-host-command-');
    const secret = 'sk-live-abcdef0123456789';
    const failure = await runHostCommand({
      argv: ['sh', '-c', `echo "API_TOKEN=${secret}"; exit 1`],
      cwd: root,
      timeoutMs: 10_000,
    }).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(failure).toContain('exited 1');
    expect(failure).not.toContain(secret);
    expect(failure).toContain('[redacted]');
  });

  test('a command that overruns its bound is stopped, and the refusal says the bound was exceeded', async () => {
    const root = await tempRoot('devkit-host-command-');
    await expect(
      runHostCommand({ argv: ['sleep', '30'], cwd: root, timeoutMs: 200 }),
    ).rejects.toThrow('command-timeout-exceeded');
  });
});

describe('the log of a command is kept whatever way the command ends', () => {
  const overrun = (logFile: string, cwd: string) =>
    runHostCommand({
      argv: ['/bin/sh', '-c', 'echo emitted-before-timeout; sleep 30'],
      cwd,
      timeoutMs: 120,
      logFile,
    });

  test('a command stopped at its deadline leaves the output it emitted and its bound error', async () => {
    const root = await tempRoot('devkit-host-command-');
    const logFile = path.join(root, 'deadline.log');
    const failure = await overrun(logFile, root).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CommandBoundError);
    expect(failure instanceof CommandBoundError && failure.code).toBe('timeout');
    expect(await readFile(logFile, 'utf8')).toContain('emitted-before-timeout');
  });

  test('a log left by another run is replaced by the one of this command', async () => {
    const root = await tempRoot('devkit-host-command-');
    const logFile = path.join(root, 'stale.log');
    await writeFile(logFile, 'stale-from-other-run\n');
    await expect(overrun(logFile, root)).rejects.toBeInstanceOf(CommandBoundError);
    const kept = await readFile(logFile, 'utf8');
    expect(kept).not.toContain('stale-from-other-run');
    expect(kept).toContain('emitted-before-timeout');
  });

  test('a command that cannot start empties the log and refuses with the start error', async () => {
    const root = await tempRoot('devkit-host-command-');
    const logFile = path.join(root, 'start.log');
    await writeFile(logFile, 'stale-from-other-run\n');
    await expect(
      runHostCommand({
        argv: [path.join(root, 'no-such-executable')],
        cwd: root,
        timeoutMs: 10_000,
        logFile,
      }),
    ).rejects.toBeInstanceOf(CommandStartError);
    expect(await readFile(logFile, 'utf8')).toBe('');
  });

  test('a log that cannot be written is reported beside the refusal of the command, not instead of it', async () => {
    const root = await tempRoot('devkit-host-command-');
    const notADirectory = path.join(root, 'plain-file');
    await writeFile(notADirectory, 'x');
    const logFile = path.join(notADirectory, 'run.log');
    const failure = await overrun(logFile, root).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError))
      throw new Error('expected an AggregateError');
    expect(failure.message).toContain('failed and its log was not saved');
    expect(failure.message).toContain(logFile);
    expect(failure.errors.some((error) => error instanceof CommandBoundError)).toBe(true);
    expect(failure.errors).toHaveLength(2);
  });

  test('a nonzero exit and an unwritable log retain both failures and the redacted output', async () => {
    const root = await tempRoot('devkit-host-command-');
    const notADirectory = path.join(root, 'not-a-directory');
    await writeFile(notADirectory, 'x');
    const failure = await runHostCommand({
      argv: [
        '/bin/sh',
        '-c',
        'echo command-output; echo API_TOKEN=private-token; exit 3',
      ],
      cwd: root,
      timeoutMs: 10_000,
      logFile: path.join(notADirectory, 'run.log'),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('both failures were lost');
    expect(failure.message).toContain('exited 3');
    expect(failure.message).toContain('command-output');
    expect(failure.message).not.toContain('private-token');
    expect(failure.errors).toHaveLength(2);
    const [commandFailure, logFailure]: unknown[] = failure.errors;
    expect(commandFailure instanceof Error && commandFailure.message).toContain(
      'exited 3',
    );
    expect(logFailure instanceof Error && 'code' in logFailure && logFailure.code).toBe(
      'EEXIST',
    );
  });

  test('a command that succeeds but whose log cannot be written refuses with the write error as cause', async () => {
    const root = await tempRoot('devkit-host-command-');
    const notADirectory = path.join(root, 'plain-file');
    await writeFile(notADirectory, 'x');
    const failure = await runHostCommand({
      argv: ['printf', 'ok'],
      cwd: root,
      timeoutMs: 10_000,
      logFile: path.join(notADirectory, 'run.log'),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error && failure.message).toContain('log was not saved');
    expect(failure instanceof Error && failure.cause).toBeInstanceOf(Error);
  });

  test('controls: a nonzero exit keeps the file and its tail, a success keeps the file and answers', async () => {
    const root = await tempRoot('devkit-host-command-');
    await mkdir(path.join(root, 'log'));
    const failedLog = path.join(root, 'log', 'control-failed.log');
    await expect(
      runHostCommand({
        argv: ['/bin/sh', '-c', 'echo control-output; exit 3'],
        cwd: root,
        timeoutMs: 10_000,
        logFile: failedLog,
      }),
    ).rejects.toThrow('exited 3: control-output');
    expect(await readFile(failedLog, 'utf8')).toContain('control-output');

    const okLog = path.join(root, 'log', 'control-ok.log');
    expect(
      await runHostCommand({
        argv: ['/bin/sh', '-c', 'echo control-ok'],
        cwd: root,
        timeoutMs: 10_000,
        logFile: okLog,
      }),
    ).toBe('control-ok');
    expect(await readFile(okLog, 'utf8')).toContain('control-ok');
  });
});

describe('the gate account is named once', () => {
  function recordingShell() {
    const seen: HostCommandInput[] = [];
    const shell = createTransactionShell(
      async (input) => {
        seen.push(input);
        return 'answered';
      },
      { gateUser: 'build-user', repositoryRoot: '/work/repository' },
    );
    return { seen, shell };
  }

  test('root commands run as the owner, with the bound a host command has', async () => {
    const { seen, shell } = recordingShell();
    expect(await shell.root(['git', 'status'], '/work/workspace')).toBe('answered');
    expect(seen).toEqual([
      {
        argv: ['git', 'status'],
        cwd: '/work/workspace',
        timeoutMs: HOST_COMMAND_TIMEOUT_MS,
      },
    ]);
  });

  test('gate-user commands carry the account, and handing a directory over is one chown', async () => {
    const { seen, shell } = recordingShell();
    await shell.gateUser(['git', 'rev-parse', 'HEAD'], '/work/workspace');
    await shell.handToGateUser('/work/assets');
    expect(seen[0]).toMatchObject({ user: 'build-user', cwd: '/work/workspace' });
    expect(seen[1]).toMatchObject({
      argv: ['chown', '-R', 'build-user:build-user', '/work/assets'],
      cwd: '/work/repository',
    });
    expect(seen[1]?.user).toBeUndefined();
  });
});
