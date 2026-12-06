import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/index.ts';
import { buildRemoteDevkitRunCommand } from '../src/node/remote-devkit-run.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import {
  COMMAND_NOT_STARTED_PREFIX,
  isRemoteDevkitRunUnavailable,
  RUN_REFUSED_EXIT,
  wrapRemoteDevkitRun,
} from '../src/run-observation.ts';

const tempRoot = temporaryRoots();

async function createExecutable(filePath: string, body: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, body);
  await chmod(filePath, 0o755);
}

/**
 * Stub binary that records its exact argv into `argvLog`, writes a simulated runner diagnostic
 * line to stderr, and executes everything after `--` directly so stdout/stderr isolation can be
 * verified end-to-end.
 */
function stubDevkitScript(argvLog: string, mode: 'devkit' | 'devkit-run'): string {
  const shiftRun =
    mode === 'devkit'
      ? `if [ "$1" != "run" ]; then echo "expected run subcommand" >&2; exit 99; fi\n`
      : '';
  return [
    '#!/bin/sh',
    'set -eu',
    `printf '%s\\0' "$@" > ${JSON.stringify(argvLog)}`,
    shiftRun,
    'printf "runner-diag: admitted\\n" >&2',
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "--" ]; then',
    '    shift',
    '    exec "$@"',
    '  fi',
    '  shift',
    'done',
    'exit 98',
    '',
  ].join('\n');
}

async function readArgvLog(filePath: string): Promise<string[]> {
  const raw = await readFile(filePath, 'utf8');
  return raw.split('\0').filter((_, index, all) => index < all.length - 1);
}

describe('remote devkit run wrapper', () => {
  test('resolves devkit on PATH, isolates inner 2>&1 stdout from runner stderr, and round-trips argv through parseRunArguments', async () => {
    const root = await tempRoot('devkit-remote-run-path-');
    const pathDir = path.join(root, 'path-bin');
    const homeDir = path.join(root, 'home with spaces');
    const argvLog = path.join(root, 'argv.bin');
    await mkdir(homeDir, { recursive: true });
    await createExecutable(
      path.join(pathDir, 'devkit'),
      stubDevkitScript(argvLog, 'devkit'),
    );

    const innerCommand =
      'printf "%s\\n" "json-stdout" && printf "%s\\n" "inner-err-to-out" >&2';
    const wrapped = wrapRemoteDevkitRun({
      command: `(${innerCommand}) 2>&1`,
      label: 'linux-probe-1',
      kind: 'verify',
      project: 'example-project',
      task: '2026-12-06-example-task',
      memoryMb: 2048,
      waitSeconds: 300,
    });

    const result = await runProcess(['/bin/sh', '-eu', '-c', `${wrapped} | cat`], root, {
      environment: { PATH: `${pathDir}:/usr/bin:/bin`, HOME: homeDir },
      exact: true,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(0);
    // Runner stderr stayed strictly on stderr and did not corrupt stdout despite inner 2>&1.
    expect(result.stdout).toBe('json-stdout\ninner-err-to-out\n');
    expect(result.stderr).toBe('runner-diag: admitted\n');
    expect(isRemoteDevkitRunUnavailable(result)).toBe(false);

    const argv = await readArgvLog(argvLog);
    expect(argv[0]).toBe('run');
    const parsed = parseRunArguments(argv.slice(1));
    expect(parsed).toMatchObject({
      label: 'linux-probe-1',
      kind: 'verify',
      projectId: 'example-project',
      task: '2026-12-06-example-task',
      memoryMb: 2048,
      wait: { seconds: 300 },
      argv: ['/bin/sh', '-c', '--', `(${innerCommand}) 2>&1`],
    });
  });

  test('prefers $HOME/.local/bin/devkit over PATH/devkit-run, handles spaces in HOME, and falls back to systemBinDirs and devkit-run', async () => {
    const root = await tempRoot('devkit-remote-run-precedence-');
    const pathDir = path.join(root, 'path-bin');
    const systemDir = path.join(root, 'sys-bin');
    const homeDir = path.join(root, 'home with spaces');
    const homeDevkitLog = path.join(root, 'home-devkit.bin');
    const pathDevkitRunLog = path.join(root, 'path-devkit-run.bin');
    const sysDevkitLog = path.join(root, 'sys-devkit.bin');

    await createExecutable(
      path.join(pathDir, 'devkit-run'),
      stubDevkitScript(pathDevkitRunLog, 'devkit-run'),
    );
    await createExecutable(
      path.join(homeDir, '.local/bin/devkit'),
      stubDevkitScript(homeDevkitLog, 'devkit'),
    );

    // 1. $HOME/.local/bin/devkit beats PATH/devkit-run.
    const cmdHome = buildRemoteDevkitRunCommand(
      {
        command: 'printf "from-home"',
        label: 'home-pref',
        kind: 'test',
        waitSeconds: 0,
      },
      { systemBinDirs: [systemDir] },
    );
    const homeRes = await runProcess(['/bin/sh', '-eu', '-c', cmdHome], root, {
      environment: { PATH: `${pathDir}:/usr/bin:/bin`, HOME: homeDir },
      timeoutMs: 30_000,
    });
    expect(homeRes.exitCode).toBe(0);
    expect(homeRes.stdout).toBe('from-home');
    expect(await lstatOrNull(pathDevkitRunLog)).toBeNull();
    const homeArgv = await readArgvLog(homeDevkitLog);
    expect(homeArgv[0]).toBe('run');
    expect(parseRunArguments(homeArgv.slice(1)).wait).toEqual({ seconds: 0 });

    // 2. systemBinDirs/devkit beats $HOME/.local/bin/devkit.
    await createExecutable(
      path.join(systemDir, 'devkit'),
      stubDevkitScript(sysDevkitLog, 'devkit'),
    );
    const sysRes = await runProcess(['/bin/sh', '-eu', '-c', cmdHome], root, {
      environment: { PATH: `${pathDir}:/usr/bin:/bin`, HOME: homeDir },
      timeoutMs: 30_000,
    });
    expect(sysRes.exitCode).toBe(0);
    expect(await lstatOrNull(sysDevkitLog)).not.toBeNull();

    // 3. Falls back to PATH/devkit-run without prepending `run` when no devkit binary exists.
    const cmdRunFallback = buildRemoteDevkitRunCommand(
      {
        command: 'printf "from-devkit-run"',
        label: 'fallback-run',
        kind: 'quality',
        observeOnly: true,
      },
      { systemBinDirs: [] },
    );
    const runRes = await runProcess(['/bin/sh', '-eu', '-c', cmdRunFallback], root, {
      environment: {
        PATH: `${pathDir}:/usr/bin:/bin`,
        HOME: path.join(root, 'empty-home'),
      },
      timeoutMs: 30_000,
    });
    expect(runRes.exitCode).toBe(0);
    expect(runRes.stdout).toBe('from-devkit-run');
    const runArgv = await readArgvLog(pathDevkitRunLog);
    expect(runArgv[0]).toBe('--label');
    expect(parseRunArguments(runArgv).observeOnly).toBe(true);
  });

  test('skips shell functions, directories and non-executable files named devkit and handles leading-dash commands, quotes, $VAR, newlines, cd && and outer $@', async () => {
    const root = await tempRoot('devkit-remote-run-posix-');
    const decoyDir = path.join(root, 'decoy-bin');
    const nonExecDir = path.join(root, 'nonexec-bin');
    const realSysDir = path.join(root, 'real-sys');
    const argvLog = path.join(root, 'argv.bin');
    // Directory named `devkit` with 0755 must not match `[ -f ] && [ -x ]`.
    await mkdir(path.join(decoyDir, 'devkit'), { recursive: true });
    await chmod(path.join(decoyDir, 'devkit'), 0o755);
    // Non-executable file named `devkit` with 0644 must be skipped.
    await mkdir(nonExecDir, { recursive: true });
    await writeFile(path.join(nonExecDir, 'devkit'), '#!/bin/sh\nexit 97\n');
    await chmod(path.join(nonExecDir, 'devkit'), 0o644);
    await createExecutable(
      path.join(realSysDir, 'devkit'),
      stubDevkitScript(argvLog, 'devkit'),
    );

    // 1. Shell function shadowing `devkit` in `command -v` is ignored and falls through to realSysDir.
    const specialCmd = "printf '%s\\n' 'single' \"double\" '$LITERAL'\nprintf 'line2'";
    const wrapped = buildRemoteDevkitRunCommand(
      { command: specialCmd, label: 'posix-safe', kind: 'test' },
      { systemBinDirs: [decoyDir, nonExecDir, realSysDir] },
    );
    const shadowedScript = [
      'readonly p=outer-readonly',
      'devkit() { echo "function-should-not-run" >&2; return 96; }',
      'set -- outer-one outer-two',
      wrapped,
      'printf "|%s|%s|%s" "$1" "$2" "$p"',
    ].join('\n');
    const res = await runProcess(['/bin/sh', '-eu', '-c', shadowedScript], root, {
      environment: {
        PATH: `${decoyDir}:${nonExecDir}:/usr/bin:/bin`,
        HOME: path.join(root, 'no-home'),
      },
      timeoutMs: 30_000,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe(
      'single\ndouble\n$LITERAL\nline2|outer-one|outer-two|outer-readonly',
    );

    // 2. Command starting with `-` is executed cleanly via `/bin/sh -c -- <cmd>` (not parsed as a sh flag).
    const dashCmd = buildRemoteDevkitRunCommand(
      {
        command: '-not-a-flag 2>/dev/null || printf "dash-handled"',
        label: 'dash-cmd',
        kind: 'test',
      },
      { systemBinDirs: [realSysDir] },
    );
    const dashRes = await runProcess(['/bin/sh', '-eu', '-c', dashCmd], root, {
      environment: { PATH: '/usr/bin:/bin', HOME: root },
      timeoutMs: 30_000,
    });
    expect(dashRes.exitCode).toBe(0);
    expect(dashRes.stdout).toBe('dash-handled');

    // 3. Composition with `cd /nonexistent && <wrapped>` short-circuits without running wrapped command.
    const marker = path.join(root, 'must-not-exist.txt');
    const guarded = buildRemoteDevkitRunCommand(
      {
        command: `printf "ran" > ${JSON.stringify(marker)}`,
        label: 'cd-guard',
        kind: 'test',
      },
      { systemBinDirs: [realSysDir] },
    );
    const cdRes = await runProcess(
      [
        '/bin/sh',
        '-c',
        `cd ${JSON.stringify(path.join(root, 'missing-dir'))} 2>/dev/null && ${guarded}`,
      ],
      root,
      { environment: { PATH: '/usr/bin:/bin', HOME: root }, timeoutMs: 30_000 },
    );
    expect(cdRes.exitCode).not.toBe(0);
    expect(await lstatOrNull(marker)).toBeNull();
  });

  test('fails closed with exit 75 and command not started without running payload when devkit is missing (including sh -eu and bash -euo pipefail with unset/empty HOME)', async () => {
    const root = await tempRoot('devkit-remote-run-missing-');
    const marker = path.join(root, 'payload-ran.txt');
    const missingScript = buildRemoteDevkitRunCommand(
      {
        command: `printf "bypassed" > ${JSON.stringify(marker)}`,
        label: 'must-fail-closed',
        kind: 'gate',
      },
      { systemBinDirs: [] },
    );

    // Public wrapRemoteDevkitRun uses the same canonical fail-closed footer and includes /usr/local/bin.
    const publicScript = wrapRemoteDevkitRun({
      command: 'echo probe',
      label: 'must-fail-closed',
      kind: 'gate',
    });
    expect(publicScript).toContain('/usr/local/bin/devkit');
    expect(publicScript).toContain(['$', '{HOME}/.local/bin/devkit'].join(''));
    expect(publicScript).toContain(`exit ${RUN_REFUSED_EXIT}`);
    expect(publicScript).toContain(COMMAND_NOT_STARTED_PREFIX);

    for (const [shellArgs, env] of [
      [['/bin/sh', '-eu', '-c', missingScript], { PATH: '/usr/bin:/bin' }],
      [['/bin/sh', '-eu', '-c', missingScript], { PATH: '/usr/bin:/bin', HOME: '' }],
      [
        ['/bin/bash', '--norc', '--noprofile', '-euo', 'pipefail', '-c', missingScript],
        { PATH: '/usr/bin:/bin' },
      ],
    ] satisfies [[string, ...string[]], Record<string, string>][]) {
      const result = await runProcess(shellArgs, root, {
        environment: env,
        exact: true,
        timeoutMs: 30_000,
      });
      expect(result.exitCode).toBe(RUN_REFUSED_EXIT);
      expect(result.stdout).toBe('');
      expect(result.stderr.startsWith(COMMAND_NOT_STARTED_PREFIX)).toBe(true);
      expect(result.stderr.endsWith('\n')).toBe(true);
      expect(isRemoteDevkitRunUnavailable(result)).toBe(true);
    }
    expect(await lstatOrNull(marker)).toBeNull();
  });

  test('isRemoteDevkitRunUnavailable classifies refusal/unavailable vs success, signal termination and ordinary command failures', () => {
    expect(RUN_REFUSED_EXIT).toBe(75);
    expect(COMMAND_NOT_STARTED_PREFIX).toBe('command not started: ');

    // Positive controls: exit 75 (even without stderr) and non-zero exits with line-leading prefix.
    expect(isRemoteDevkitRunUnavailable({ status: RUN_REFUSED_EXIT })).toBe(true);
    expect(isRemoteDevkitRunUnavailable({ exitCode: RUN_REFUSED_EXIT, stderr: '' })).toBe(
      true,
    );
    expect(
      isRemoteDevkitRunUnavailable({
        status: 127,
        stderr: 'command not started: devkit binary not found\n',
      }),
    ).toBe(true);
    expect(
      isRemoteDevkitRunUnavailable({
        status: 1,
        stderr:
          'Warning: Permanently added host\r\n  command not started: queue busy\r\n',
      }),
    ).toBe(true);
    expect(
      isRemoteDevkitRunUnavailable({
        exitCode: 127,
        stderr: Buffer.from('command not started: missing\n', 'utf8'),
      }),
    ).toBe(true);
    expect(
      isRemoteDevkitRunUnavailable({
        exitCode: 1,
        stderr: new TextEncoder().encode('\tcommand not started: lock busy\n'),
      }),
    ).toBe(true);
    // Explicit `status: undefined` with `exitCode` (valid under default TS optional properties).
    expect(
      isRemoteDevkitRunUnavailable({
        status: undefined,
        exitCode: RUN_REFUSED_EXIT,
      }),
    ).toBe(true);
    expect(
      isRemoteDevkitRunUnavailable({
        status: undefined,
        exitCode: 127,
        stderr: 'command not started: devkit missing\n',
      }),
    ).toBe(true);

    // Negative controls: status 0 (even with prefix), null/non-integer exits, mid-line prefix, and ordinary failures.
    expect(
      isRemoteDevkitRunUnavailable({
        status: Number.NaN,
        stderr: 'command not started: x\n',
      }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({ exitCode: 1.5, stderr: 'command not started: x\n' }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({
        status: 0,
        stderr: 'command not started: printed by test fixture\n',
      }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({
        exitCode: 0,
        stderr: new TextEncoder().encode(
          'command not started: printed by test fixture\n',
        ),
      }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({
        status: null,
        stderr: 'command not started: killed by signal\n',
      }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({
        exitCode: null,
        stderr: Buffer.from('command not started: killed by signal\n'),
      }),
    ).toBe(false);
    expect(
      isRemoteDevkitRunUnavailable({
        status: 1,
        stderr: 'test log: command not started: not at line start\n',
      }),
    ).toBe(false);
    for (const ordinaryCode of [1, 42, 64, 127, 130, 255]) {
      expect(
        isRemoteDevkitRunUnavailable({
          status: ordinaryCode,
          stderr: 'ordinary failure output\n',
        }),
      ).toBe(false);
    }
  });

  test('validates inputs strictly matching parseRunArguments boundaries', () => {
    // Valid boundary cases pass.
    expect(() =>
      wrapRemoteDevkitRun({
        command: 'echo ok',
        label: 'a'.repeat(48),
        kind: 'acceptance',
        memoryMb: 9_999_999,
        waitSeconds: 999_999,
        observeOnly: false,
      }),
    ).not.toThrow();
    expect(() =>
      wrapRemoteDevkitRun({
        command: 'echo ok',
        label: 'a',
        kind: 'build',
        memoryMb: 1,
        waitSeconds: 0,
      }),
    ).not.toThrow();

    // Unknown key rejected by z.strictObject.
    const extraKeyInput: Parameters<typeof wrapRemoteDevkitRun>[0] & {
      projectId: string;
    } = {
      command: 'echo ok',
      label: 'valid',
      kind: 'test',
      projectId: 'wrong-key-name',
    };
    expect(() => wrapRemoteDevkitRun(extraKeyInput)).toThrow();

    // Invalid fields & mutually exclusive combinations fail closed.
    const invalidCases: Array<Parameters<typeof wrapRemoteDevkitRun>[0]> = [
      { command: '', label: 'ok', kind: 'test' },
      { command: '   \n\t  ', label: 'ok', kind: 'test' },
      { command: 'echo ok\0bad', label: 'ok', kind: 'test' },
      { command: 'echo ok', label: 'a'.repeat(49), kind: 'test' },
      { command: 'echo ok', label: 'UPPER', kind: 'test' },
      { command: 'echo ok', label: 'ok', kind: 'test', project: '--' },
      { command: 'echo ok', label: 'ok', kind: 'test', task: '--' },
      { command: 'echo ok', label: 'ok', kind: 'test', task: 'has space' },
      { command: 'echo ok', label: 'ok', kind: 'test', task: 'a\0b' },
      { command: 'echo ok', label: 'ok', kind: 'test', memoryMb: 0 },
      { command: 'echo ok', label: 'ok', kind: 'test', memoryMb: 10_000_000 },
      { command: 'echo ok', label: 'ok', kind: 'test', waitSeconds: -1 },
      { command: 'echo ok', label: 'ok', kind: 'test', waitSeconds: 1.5 },
      { command: 'echo ok', label: 'ok', kind: 'test', waitSeconds: 1_000_000 },
      {
        command: 'echo ok',
        label: 'ok',
        kind: 'test',
        observeOnly: true,
        waitSeconds: 0,
      },
      { command: 'echo ok', label: 'ok', kind: 'test', observeOnly: true, memoryMb: 512 },
    ];
    for (const bad of invalidCases) {
      expect(() => wrapRemoteDevkitRun(bad)).toThrow();
    }
    expect(() =>
      buildRemoteDevkitRunCommand(
        { command: 'echo ok', label: 'ok', kind: 'test' },
        { systemBinDirs: ['relative/bin'] },
      ),
    ).toThrow('remote-devkit-run-bin-dir-invalid');
    expect(() =>
      buildRemoteDevkitRunCommand(
        { command: 'echo ok', label: 'ok', kind: 'test' },
        { systemBinDirs: ['/usr/local/bin\0bad'] },
      ),
    ).toThrow('remote-devkit-run-bin-dir-invalid');
  });
});
