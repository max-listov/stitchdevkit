import { describe, expect, test } from 'bun:test';
import { needs, testRequiring } from './fixtures/native-required.ts';
import {
  requireProcess,
  requireProcessSync,
  runProcess,
  runProcessBytes,
  runProcessSync,
} from './fixtures/run-process.ts';
import { until } from './fixtures/until.ts';

const CWD = process.cwd();

const sh = (script: string): [string, ...string[]] => ['sh', '-c', script];

const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // tolerates: `kill(pid, 0)` throws exactly when no such process exists, which is the answer.
    return false;
  }
};

describe('what a test may state about a command it runs to the end', () => {
  test('output is trimmed unless the test asks for it exactly', async () => {
    const argv = sh('printf "out\\n"; printf "err\\n" >&2');
    expect(await runProcess(argv, CWD)).toEqual({
      exitCode: 0,
      stdout: 'out',
      stderr: 'err',
    });
    expect(await runProcess(argv, CWD, { exact: true })).toEqual({
      exitCode: 0,
      stdout: 'out\n',
      stderr: 'err\n',
    });
  });

  test('bytes that are not text come back as they were written', async () => {
    const result = await runProcessBytes(['sh', '-c', 'printf "\\000\\200\\377"'], CWD);
    expect(result.exitCode).toBe(0);
    expect(Array.from(result.stdout)).toEqual([0, 128, 255]);
    expect(result.stderr.length).toBe(0);
  });

  test('standard input is delivered and closed', async () => {
    const result = await runProcess(['cat'], CWD, {
      stdin: new TextEncoder().encode('from the test'),
    });
    expect(result.stdout).toBe('from the test');
  });

  test('the environment is the caller’s with additions laid over it, or exactly the declared one', async () => {
    const read = sh('printf "%s|%s" "$ADDED" "$HOME"');
    expect(
      (await runProcess(read, CWD, { environmentWith: { ADDED: 'yes' } })).stdout,
    ).toBe(`yes|${Bun.env.HOME}`);
    /* Negative control: a declared environment carries nothing of the caller's. */
    expect(
      (await runProcess(read, CWD, { environment: { PATH: '/usr/bin:/bin' } })).stdout,
    ).toBe('|');
    await expect(
      runProcess(read, CWD, { environment: {}, environmentWith: {} }),
    ).rejects.toThrow('not both');
  });

  test('a helper the command leaves in its group is stopped, unless the test says why it stays', async () => {
    const start = sh('sleep 120 >/dev/null 2>&1 & echo $!');
    const stopped = Number((await runProcess(start, CWD)).stdout);
    await until(() => !exists(stopped), 5_000);

    const stays = Number(
      (await runProcess(start, CWD, { leaves: 'a helper the test reaps itself' })).stdout,
    );
    try {
      expect(exists(stays)).toBe(true);
    } finally {
      process.kill(stays, 'SIGKILL');
    }
  });

  test('a command that fails says what it ran and what it wrote', async () => {
    await expect(
      requireProcess(['sh', '-c', 'echo why >&2; exit 4'], CWD),
    ).rejects.toThrow(/Command failed \(4\): sh -c echo why >&2; exit 4\nwhy/);
  });
});

describe('what a test may state about a short command it runs while it holds the thread', () => {
  test('the default environment uses the current isolated test cache and scratch', () => {
    const result = runProcessSync(
      [
        process.execPath,
        '-e',
        'console.log(JSON.stringify({cache:process.env.BUN_INSTALL_CACHE_DIR,tmp:process.env.TMPDIR}))',
      ],
      CWD,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      cache: Bun.env.BUN_INSTALL_CACHE_DIR,
      tmp: Bun.env.TMPDIR,
    });
    expect(Bun.env.BUN_INSTALL_CACHE_DIR).toBeDefined();
  });

  test('the exit and both streams, trimmed or exact', () => {
    const argv = sh('printf "out\\n"; printf "err\\n" >&2; exit 3');
    expect(runProcessSync(argv, CWD)).toEqual({
      exitCode: 3,
      stdout: 'out',
      stderr: 'err',
    });
    expect(runProcessSync(argv, CWD, { exact: true })).toEqual({
      exitCode: 3,
      stdout: 'out\n',
      stderr: 'err\n',
    });
  });

  test('a command that outlives its deadline is refused, not read as an exit', () => {
    expect(() => runProcessSync(['sleep', '30'], CWD, { timeoutMs: 100 })).toThrow(
      'ended by',
    );
  });

  test('a command that writes past its cap is refused', () => {
    expect(() =>
      runProcessSync(['sh', '-c', 'head -c 100000 /dev/zero'], CWD, {
        maxOutputBytes: 1024,
      }),
    ).toThrow('ended by');
  });

  test('a required command returns its output or names its failure', () => {
    expect(requireProcessSync(['echo', 'ok'], CWD)).toBe('ok');
    expect(() => requireProcessSync(['sh', '-c', 'echo no >&2; exit 2'], CWD)).toThrow(
      /Command failed \(2\)/,
    );
  });

  test('the environment follows the same two ways as the awaited runner', () => {
    expect(
      runProcessSync(sh('printf "%s" "$ADDED"'), CWD, {
        environmentWith: { ADDED: 'yes' },
      }).stdout,
    ).toBe('yes');
    expect(
      runProcessSync(sh('printf "%s" "$ADDED"'), CWD, {
        environment: { PATH: '/usr/bin:/bin' },
      }).stdout,
    ).toBe('');
  });

  testRequiring(needs.root())(
    'the command runs as the user and group the test names',
    () => {
      const own = runProcessSync(['id', '-u'], CWD);
      expect(own.stdout).toBe(String(process.getuid?.()));
      const other = runProcessSync(['sh', '-c', 'echo "$(id -u):$(id -g)"'], '/', {
        uid: 65534,
        gid: 65533,
      });
      expect(other).toEqual({ exitCode: 0, stdout: '65534:65533', stderr: '' });
    },
  );
});
