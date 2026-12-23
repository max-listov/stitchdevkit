import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const flushStreamsModule = path.resolve(
  import.meta.dir,
  '../src/node/commands/flush-streams.ts',
);
const devkitCliModule = path.resolve(import.meta.dir, '../src/devkit-cli.ts');

async function readSlowPipeText(
  stream: ReadableStream<Uint8Array>,
  chunkDelayMs: number,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let chunks = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      chunks += 1;
      if (chunkDelayMs > 0 && chunks <= 4) {
        // sleeps: trickle early pipe reads so backpressure stays active across multiple writes
        await Bun.sleep(chunkDelayMs);
      }
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

describe('flushNodeProcessStreams on piped Bun streams', () => {
  test('delivers > 1.5 MiB single-write JSON stdout into a slow pipe before process.exit', async () => {
    const root = await tempRoot('flush-streams-large-stdout-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        'const payload = JSON.stringify({',
        "  schema: 'large-stdout/v1',",
        "  entries: Array.from({ length: 24_000 }, (_, index) => ({ index, text: 'a'.repeat(48) })),",
        '});',
        "const ok = process.stdout.write(payload + '\\n');",
        'const started = performance.now();',
        'await flushNodeProcessStreams();',
        'const elapsedMs = Math.round(performance.now() - started);',
        "process.stderr.write('ok=' + ok + ' elapsed=' + elapsedMs);",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['sh', '-c', `"${process.execPath}" "${driver}" | (sleep 0.25; cat)`],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    const match = /^ok=(true|false) elapsed=(\d+)$/.exec(stderr.trim());
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe('false');
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(1_500_000);
    const parsed: unknown = JSON.parse(stdout);
    expect(parsed).toMatchObject({
      schema: 'large-stdout/v1',
      entries: { length: 24_000 },
    });
  }, 30_000);

  test('an empty write("", cb) while a > 1.5 MiB write is in flight does not release flushNodeProcessStreams early', async () => {
    const root = await tempRoot('flush-streams-empty-write-in-flight-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        'const payload = JSON.stringify({',
        "  schema: 'empty-write-in-flight/v1',",
        "  entries: Array.from({ length: 24_000 }, (_, index) => ({ index, text: 'm'.repeat(48) })),",
        '});',
        "const ok = process.stdout.write(payload + '\\n');",
        'let emptySettled = false;',
        "process.stdout.write('', () => { emptySettled = true; });",
        'await flushNodeProcessStreams();',
        "process.stderr.write('ok=' + ok + ' emptySettled=' + emptySettled);",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['sh', '-c', `"${process.execPath}" "${driver}" | (sleep 0.25; cat)`],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    expect(stderr.trim()).toBe('ok=false emptySettled=true');
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(1_500_000);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: 'empty-write-in-flight/v1',
      entries: { length: 24_000 },
    });
  }, 30_000);

  test('delivers > 1.5 MiB across many small chunks and stderr into slow pipes before process.exit', async () => {
    const root = await tempRoot('flush-streams-chunked-and-stderr-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        "const line = 'b'.repeat(1_023) + '\\n';",
        'for (let index = 0; index < 1_500; index += 1) {',
        '  process.stdout.write(line);',
        '}',
        "process.stdout.write('STDOUT_TAIL\\n');",
        "process.stderr.write('e'.repeat(1_500_000) + 'STDERR_TAIL\\n');",
        'await flushNodeProcessStreams();',
        'process.exit(0);',
      ].join('\n'),
    );

    const child = spawnUnderTest([process.execPath, driver], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    // sleeps: hold both stdout and stderr pipes unread so both saturate before drain
    await Bun.sleep(250);
    const [stdout, stderr, exitCode] = await Promise.all([
      readSlowPipeText(child.stdout, 10),
      readSlowPipeText(child.stderr, 10),
      child.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(Buffer.byteLength(stdout)).toBe(
      1_500 * 1_024 + Buffer.byteLength('STDOUT_TAIL\n'),
    );
    expect(stdout.endsWith('STDOUT_TAIL\n')).toBeTrue();
    expect(Buffer.byteLength(stderr)).toBe(
      1_500_000 + Buffer.byteLength('STDERR_TAIL\n'),
    );
    expect(stderr.endsWith('STDERR_TAIL\n')).toBeTrue();
  }, 30_000);

  test('delivers > 1.5 MiB JSON through runDevkitCli + flushNodeProcessStreams + process.exit into a slow pipe', async () => {
    const root = await tempRoot('flush-streams-devkit-cli-');
    const driver = path.join(root, 'devkit-driver.ts');
    await writeFile(
      driver,
      [
        `import { runDevkitCli } from ${JSON.stringify(devkitCliModule)};`,
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        'const payload = JSON.stringify({',
        "  schema: 'devkit-cli-large/v1',",
        "  entries: Array.from({ length: 24_000 }, (_, index) => ({ index, text: 'd'.repeat(48) })),",
        '});',
        'const code = await runDevkitCli({',
        "  args: ['run', 'echo'],",
        '  runPlace: async () => {',
        "    process.stdout.write(payload + '\\n');",
        '    return 0;',
        '  },',
        '});',
        'process.exitCode = code;',
        'await flushNodeProcessStreams();',
        'process.exit(code);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['sh', '-c', `"${process.execPath}" "${driver}" | (sleep 0.25; cat)`],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(1_500_000);
    expect(JSON.parse(stdout)).toMatchObject({
      schema: 'devkit-cli-large/v1',
      entries: { length: 24_000 },
    });
  }, 30_000);

  test('resolves immediately when the pipe already drained before flushNodeProcessStreams is called', async () => {
    const root = await tempRoot('flush-streams-early-drain-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        /* A reader fast enough takes the whole write at once; then there is no drain to wait for. */
        "const taken = process.stdout.write('c'.repeat(1_000_000) + 'DONE\\n');",
        "if (!taken) await new Promise((resolve) => process.stdout.once('drain', resolve));",
        'const started = performance.now();',
        'await flushNodeProcessStreams(5_000);',
        'const elapsedMs = Math.round(performance.now() - started);',
        "process.stderr.write('elapsed=' + elapsedMs);",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      [process.execPath, driver],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    expect(stdout.endsWith('DONE\n')).toBeTrue();
    expect(Buffer.byteLength(stdout)).toBe(1_000_005);
    const match = /^elapsed=(\d+)$/.exec(stderr.trim());
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBeLessThan(1_000);
  }, 30_000);

  test('exits cleanly without hanging or throwing on a closed reader (EPIPE)', async () => {
    const root = await tempRoot('flush-streams-epipe-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        "process.stdout.write('z'.repeat(1_500_000));",
        'const started = performance.now();',
        'await flushNodeProcessStreams(5_000);',
        'const elapsedMs = Math.round(performance.now() - started);',
        "process.stderr.write('elapsed=' + elapsedMs);",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['sh', '-c', `"${process.execPath}" "${driver}" | head -c 16`],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toBe('z'.repeat(16));
    const match = /^elapsed=(\d+)$/.exec(stderr.trim());
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBeLessThan(2_000);
  }, 30_000);

  test('bounds shutdown at timeoutMs when a reader keeps the pipe open without reading', async () => {
    const root = await tempRoot('flush-streams-stalled-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        "process.stdout.write('s'.repeat(1_000_000));",
        'const started = performance.now();',
        'await flushNodeProcessStreams(200);',
        'const elapsedMs = Math.round(performance.now() - started);',
        "process.stderr.write('elapsed=' + elapsedMs);",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stderr } = await runProcess(
      [
        'sh',
        '-c',
        `"${process.execPath}" "${driver}" | (sleep 1.2; head -c 1 >/dev/null)`,
      ],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    const match = /^elapsed=(\d+)$/.exec(stderr.trim());
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBeGreaterThanOrEqual(150);
    expect(Number(match?.[1])).toBeLessThan(2_000);
  }, 15_000);

  test('rethrows non-EPIPE stream errors when no other error listener is attached', async () => {
    const root = await tempRoot('flush-streams-non-epipe-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsModule)};`,
        'void flushNodeProcessStreams;',
        "const error = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });",
        "process.stdout.emit('error', error);",
      ].join('\n'),
    );

    const { exitCode, stderr } = await runProcess([process.execPath, driver], root, {
      exact: true,
    });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('no space left on device');
  }, 15_000);

  test('negative control: empty write("", cb) before process.exit truncates > 1.5 MiB JSON on a slow pipe', async () => {
    const root = await tempRoot('flush-streams-negative-control-');
    const driver = path.join(root, 'driver.ts');
    await writeFile(
      driver,
      [
        'const payload = JSON.stringify({',
        "  schema: 'negative-control/v1',",
        "  entries: Array.from({ length: 24_000 }, (_, index) => ({ index, text: 'n'.repeat(48) })),",
        '});',
        "const line = payload + '\\n';",
        "process.stderr.write('expected=' + Buffer.byteLength(line));",
        'process.stdout.write(line);',
        "await new Promise<void>((resolve) => { process.stdout.write('', () => resolve()); });",
        'process.exit(0);',
      ].join('\n'),
    );

    const { exitCode, stdout, stderr } = await runProcess(
      ['sh', '-c', `"${process.execPath}" "${driver}" | (sleep 0.25; cat)`],
      root,
      { exact: true },
    );

    expect(exitCode).toBe(0);
    const expectedMatch = /^expected=(\d+)$/.exec(stderr.trim());
    expect(expectedMatch).not.toBeNull();
    const expectedBytes = Number(expectedMatch?.[1]);
    expect(expectedBytes).toBeGreaterThan(1_500_000);
    expect(Buffer.byteLength(stdout)).toBeLessThan(expectedBytes);
    expect(() => JSON.parse(stdout)).toThrow(SyntaxError);
  }, 15_000);
});
