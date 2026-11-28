import { describe, expect, test } from 'bun:test';
import {
  collectProcess,
  collectProcessBytes,
  nestedTestFailure,
  requireProcess,
  runProcess,
  spawnUnderTest,
  streamText,
} from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * The shared reader of a process a test starts. What every test that spawns a child relies on:
 * the exit code and both pipes arrive together even when a pipe is larger than the OS buffer,
 * text is exactly what was written, bytes are not decoded, a pipe the process did not open
 * reads as empty, and the bounded runner refuses what a bare spawn would let pass.
 */

const sh = (script: string): [string, ...string[]] => ['sh', '-c', script];

describe('a spawned process is read to its end', () => {
  test('the child receives the current isolated test cache and scratch environment', async () => {
    const child = spawnUnderTest(
      [
        process.execPath,
        '-e',
        'console.log(JSON.stringify({cache:process.env.BUN_INSTALL_CACHE_DIR,tmp:process.env.TMPDIR}))',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const completed = await collectProcess(child);
    expect(completed.exitCode).toBe(0);
    expect(JSON.parse(completed.stdout)).toEqual({
      cache: Bun.env.BUN_INSTALL_CACHE_DIR,
      tmp: Bun.env.TMPDIR,
    });
    expect(Bun.env.BUN_INSTALL_CACHE_DIR).toBeDefined();
  });

  test('an explicit child environment replaces the ambient environment', async () => {
    const child = spawnUnderTest(
      [
        process.execPath,
        '-e',
        'console.log(JSON.stringify({cache:process.env.BUN_INSTALL_CACHE_DIR,tmp:process.env.TMPDIR??null}))',
      ],
      {
        env: { BUN_INSTALL_CACHE_DIR: 'explicit-test-cache' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const completed = await collectProcess(child);
    expect(completed.exitCode).toBe(0);
    expect(JSON.parse(completed.stdout)).toEqual({
      cache: 'explicit-test-cache',
      tmp: null,
    });
  });

  test('exit code and both pipes are returned together, untrimmed', async () => {
    const child = spawnUnderTest(
      ['sh', '-c', 'printf "out\\n"; printf "err\\n" >&2; exit 3'],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(await collectProcess(child)).toEqual({
      exitCode: 3,
      stdout: 'out\n',
      stderr: 'err\n',
    });
  });

  test('a pipe larger than the OS buffer does not hold the exit back', async () => {
    const child = spawnUnderTest(
      [
        'sh',
        '-c',
        'head -c 300000 /dev/zero | tr "\\0" x; head -c 300000 /dev/zero | tr "\\0" y >&2',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const { exitCode, stdout, stderr } = await collectProcess(child);
    expect([exitCode, stdout.length, stderr.length]).toEqual([0, 300_000, 300_000]);
  });

  test('a pipe the process did not open reads as empty, not as an error', async () => {
    const child = spawnUnderTest(['sh', '-c', 'echo hidden; echo shown >&2'], {
      stdout: 'ignore',
      stderr: 'pipe',
    });
    expect(await collectProcess(child)).toEqual({
      exitCode: 0,
      stdout: '',
      stderr: 'shown\n',
    });
    expect(await streamText(undefined)).toBe('');
  });

  test('bytes are returned as written, not decoded', async () => {
    const child = spawnUnderTest(['sh', '-c', 'printf "\\000\\200\\377"'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const { exitCode, stdout, stderr } = await collectProcessBytes(child);
    expect(exitCode).toBe(0);
    expect(Array.from(stdout)).toEqual([0, 128, 255]);
    expect(stderr.length).toBe(0);
  });

  test('one pipe can be read alone while the other is read by the test', async () => {
    const child = spawnUnderTest(['sh', '-c', 'echo first; echo second >&2'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const err = streamText(child.stderr);
    const out = await streamText(child.stdout);
    expect([out, await err, await child.exited]).toEqual(['first\n', 'second\n', 0]);
  });
});

describe('the bounded runner refuses what a bare spawn would let pass', () => {
  test('output is trimmed and the code is the process own', async () => {
    expect(await runProcess(sh('echo " padded "; echo oops >&2; exit 2'), '/')).toEqual({
      exitCode: 2,
      stdout: 'padded',
      stderr: 'oops',
    });
  });

  test('a failure is named with its command and what it printed', async () => {
    const outcome = await requireProcess(
      sh('echo before; echo broken >&2; exit 4'),
      '/',
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    if (!(outcome instanceof Error)) throw new Error('requireProcess did not refuse');
    expect(outcome.message).toContain('Command failed (4)');
    expect(outcome.message).toContain('before');
    expect(outcome.message).toContain('broken');
    expect(await requireProcess(sh('echo fine'), '/')).toBe('fine');
  });

  test('a command that ends by a signal is a refusal, never a failure code of one', async () => {
    await expect(runProcess(sh('kill -KILL $$'), '/')).rejects.toThrow(
      'Command terminated by signal',
    );
  });

  test('a command that outlives its deadline is stopped with what it started', async () => {
    await expect(
      runProcess(sh('sleep 30 & wait'), '/', { timeoutMs: 200 }),
    ).rejects.toThrow();
  });
});

describe('a failed nested bun test leads with what failed', () => {
  const tempRoot = temporaryRoots();

  /*
   * A native fixture's failure travelled as its whole output, and a runner keeps the first and
   * last kilobyte: the nested header and the test's own log in front, the stack behind, and the
   * line saying what failed cut away. The failed test's code frame and `error:` now lead.
   */
  test('the failed test and its error come first, the whole output after', async () => {
    const root = await tempRoot('nested-test-failure-');
    const file = `${root}/nested.test.ts`;
    await Bun.write(
      file,
      [
        "import { expect, test } from 'bun:test';",
        "test('passes first', () => { expect(1).toBe(1); });",
        "test('logs a release and then fails', () => {",
        "  for (let line = 0; line < 200; line++) console.log('release progress line ' + line);",
        "  throw new Error('pm2-resource-cgroup-unknown-member: the scope gained a process');",
        '});',
      ].join('\n'),
    );
    const result = await runProcess([process.execPath, 'test', file], root, {
      timeoutMs: 60_000,
    });
    expect(result.exitCode).not.toBe(0);
    const message = nestedTestFailure(result).message;
    const head = message.slice(0, 1024);
    expect(head).toContain(
      'pm2-resource-cgroup-unknown-member: the scope gained a process',
    );
    expect(head).toContain('(fail) logs a release and then fails');
    expect(head).not.toContain('release progress line 100');
    expect(message).toContain('release progress line 100');
  });

  test('output with no failed test is kept whole, with the exit code', () => {
    expect(
      nestedTestFailure({ exitCode: 3, stdout: 'starting', stderr: 'crashed' }).message,
    ).toBe('nested run exited 3:\nstarting\ncrashed');
  });
});
