import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, runProcessBytes } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { StageLogEntrySchema } from '../src/release/log-artifact-contract.ts';

const tempRoot = temporaryRoots();

const fixture = path.join(import.meta.dir, 'fixtures', 'command-terminal-output.ts');

/* Four times the 64KiB a Linux pipe accepts in one call, so a short write is certain. */
const BURST_BYTES = 262_144;

async function teedRun(
  mode: string,
  burst: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { stdout, stderr, exitCode } = await runProcess(
    [process.execPath, fixture, mode, String(burst)],
    process.cwd(),
    { exact: true },
  );
  return { exitCode, stdout, stderr };
}

function burstLength(stdout: string): number {
  const start = stdout.indexOf('OUT-ALPHA\n') + 'OUT-ALPHA\n'.length;
  const end = stdout.indexOf('\nOUT-OMEGA\n');
  return end - start;
}

/**
 * The engine tee writes a child's bytes to the operator descriptors.
 *
 * It used to reach them through `process.stdout` and `process.stderr`, which
 * are not descriptors but Node streams Bun builds on first read: building one
 * dups fd 1, turns the shared open file description non-blocking and registers
 * the dup with epoll. Forwarding output is no reason to own process-wide state,
 * so the tee now writes the descriptor directly — and the only thing that
 * proves the swap kept its promise is bytes arriving on the real fd 1 and fd 2
 * of a real process, which is why these run the engine in a child rather than
 * against an injected sink.
 */
describe('a teed command reaches the operator descriptors', () => {
  test('ordinary, signal-only and bounded native commands deliver binary bytes unchanged', async () => {
    for (const mode of ['binary', 'binary-signal', 'binary-bounded']) {
      const { stdout, stderr, exitCode } = await runProcessBytes(
        [process.execPath, fixture, mode],
        process.cwd(),
      );
      expect(exitCode).toBe(0);
      expect(Array.from(stdout.slice(-4))).toEqual([0, 128, 255, 226]);
      expect(Array.from(stderr)).toEqual([0, 128, 255, 226]);
    }
  });

  test('stage logging decodes and flushes its own text view while terminal bytes remain raw', async () => {
    const root = await tempRoot('binary-command-log-');
    const logFile = path.join(root, 'stage.jsonl');
    const { stdout, stderr, exitCode } = await runProcessBytes(
      [process.execPath, fixture, 'binary-stage', logFile],
      process.cwd(),
    );
    expect(exitCode).toBe(0);
    expect(Array.from(stdout.slice(-4))).toEqual([0, 128, 255, 226]);
    expect(Array.from(stderr)).toEqual([0, 128, 255, 226]);
    const outputs = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => StageLogEntrySchema.parse(JSON.parse(line)))
      .filter((entry) => entry.type === 'output');
    expect(outputs).toHaveLength(2);
    for (const stream of ['stdout', 'stderr'])
      expect(outputs.find((entry) => entry.stream === stream)?.text).toBe('\u0000���');
  });
  test('both streams carry their own markers in order', async () => {
    const run = await teedRun('plain', 0);

    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('OUT-ALPHA\n');
    expect(run.stdout).toContain('OUT-OMEGA\n');
    expect(run.stdout.indexOf('OUT-ALPHA')).toBeLessThan(run.stdout.indexOf('OUT-OMEGA'));
    expect(run.stderr).toContain('ERR-ALPHA\n');
    expect(run.stderr).toContain('ERR-OMEGA\n');
    expect(run.stderr.indexOf('ERR-ALPHA')).toBeLessThan(run.stderr.indexOf('ERR-OMEGA'));
    /* Crossed streams would be as wrong as lost bytes, and just as invisible. */
    expect(run.stdout).not.toContain('ERR-ALPHA');
    expect(run.stderr).not.toContain('OUT-ALPHA');
  });

  test('a burst larger than the pipe buffer arrives whole', async () => {
    const run = await teedRun('plain', BURST_BYTES);

    expect(run.exitCode).toBe(0);
    expect(burstLength(run.stdout)).toBe(BURST_BYTES);
  });

  /*
   * A second holder of fd 1 leaves it non-blocking, so a full pipe answers
   * EAGAIN. That is a retry and not a failure; a writer that treats it as
   * terminal delivers a prefix and then stops for good.
   */
  test('the burst survives a process that also holds the node stream', async () => {
    const run = await teedRun('hold-node-stream', BURST_BYTES);

    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('holder-line\n');
    expect(burstLength(run.stdout)).toBe(BURST_BYTES);
  });
});
