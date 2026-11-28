import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES,
  FOLLOW_THROUGH_OUTPUT_TAIL_LINES,
  FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES,
} from '../src/consumer-update/budgets.ts';
import {
  followThroughCommands,
  followThroughUpdate,
  outputTail,
  shellCommandRunner,
} from '../src/consumer-update/follow-through.ts';

const tempRoot = temporaryRoots();

async function consumer(): Promise<string> {
  const root = await tempRoot('devkit-follow-through-');
  return root;
}

describe('an applied update runs what it invalidated', () => {
  test('every command runs in the consumer, in order', async () => {
    const root = await consumer();
    const lines: string[] = [];

    const outcome = await followThroughUpdate({
      commands: ['echo plugins >> trail', 'echo update >> trail', 'echo verify >> trail'],
      cwd: root,
      run: shellCommandRunner({ bunExecutable: process.execPath }),
      progress: (line) => lines.push(line),
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.steps.map((step) => step.exitCode)).toEqual([0, 0, 0]);
    expect(await readFile(path.join(root, 'trail'), 'utf8')).toBe(
      'plugins\nupdate\nverify\n',
    );
    expect(lines).toEqual([
      '→ echo plugins >> trail',
      '→ echo update >> trail',
      '→ echo verify >> trail',
    ]);
  });

  /* Each command grades what the one before produced, so a failure stops the rest. */
  test('the first failure stops the rest and names what is left to run', async () => {
    const root = await consumer();
    const lines: string[] = [];

    const outcome = await followThroughUpdate({
      commands: ['echo plugins >> trail', 'exit 3', 'echo verify >> trail'],
      cwd: root,
      run: shellCommandRunner({ bunExecutable: process.execPath }),
      progress: (line) => lines.push(line),
    });

    expect(outcome).toMatchObject({
      status: 'failed',
      steps: [{ exitCode: 0 }, { command: 'exit 3', exitCode: 3 }],
      skipped: ['echo verify >> trail'],
    });
    expect(await readFile(path.join(root, 'trail'), 'utf8')).toBe('plugins\n');
    expect(lines.at(-1)).toBe(
      '✗ exit 3 exited 3; the suite is applied, so fix this and run exit 3 && echo verify >> trail',
    );
  });

  /*
   * The verdict of a failed update said `… exited 1` and nothing of why; the reason sat in the
   * worker's stderr, which the operator never saw. The failed step keeps the end of its output.
   */
  test('a failed command keeps the end of its output, without colour, and a passing one keeps none', async () => {
    const root = await consumer();
    const noise = Array.from({ length: 40 }, (_, index) => `echo line-${index}`).join(
      '; ',
    );
    const outcome = await followThroughUpdate({
      commands: [
        'echo fine',
        `${noise}; printf '\\033[31merror: rules.fieldOrder is removed\\033[0m\\n' >&2; exit 1`,
      ],
      cwd: root,
      run: shellCommandRunner({ bunExecutable: process.execPath }),
      progress: () => {},
    });
    expect(outcome.steps[0]).not.toHaveProperty('outputTail');
    const tail = outcome.steps[1]?.outputTail ?? '';
    expect(tail.split('\n')).toHaveLength(FOLLOW_THROUGH_OUTPUT_TAIL_LINES);
    expect(tail.split('\n').at(-1)).toBe('error: rules.fieldOrder is removed');
    expect(tail).not.toContain('line-0\n');
  });

  test('stderr stays at the end of the tail even when stdout drains after it', async () => {
    const root = await consumer();
    const noise = Array.from({ length: 40 }, (_, index) => `echo line-${index}`).join(
      '; ',
    );
    const outcome = await followThroughUpdate({
      commands: [
        `printf 'error: refused before trailing stdout\\n' >&2; ${noise}; exit 1`,
      ],
      cwd: root,
      run: shellCommandRunner({ bunExecutable: process.execPath }),
      progress: () => {},
    });
    const tail = outcome.steps[0]?.outputTail ?? '';
    expect(tail.split('\n')).toHaveLength(FOLLOW_THROUGH_OUTPUT_TAIL_LINES);
    expect(tail.split('\n').at(-1)).toBe('error: refused before trailing stdout');
    expect(tail).toContain('line-39');
  });

  test('the tail is bounded in bytes and gives way from its front', () => {
    const long = Array.from(
      { length: 5 },
      (_, index) => `${index}${'x'.repeat(900)}`,
    ).join('\n');
    const tail = outputTail(`${long}\n\n   \n`);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(
      FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES,
    );
    expect(tail.startsWith('3x')).toBe(true);
    expect(tail.endsWith('x')).toBe(true);
    /* A single line longer than the bound keeps its end. */
    expect(Buffer.byteLength(outputTail('y'.repeat(9000)))).toBe(
      FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES,
    );
  });

  test('a bun command runs under the given executable, not the ambient PATH', async () => {
    const root = await consumer();
    const outcome = await followThroughUpdate({
      commands: ['bun -e "await Bun.write(\'runtime\', process.execPath)"'],
      cwd: root,
      run: shellCommandRunner({ bunExecutable: process.execPath }),
      progress: () => {},
    });
    expect(outcome.status).toBe('completed');
    expect(await readFile(path.join(root, 'runtime'), 'utf8')).toBe(process.execPath);
  });

  test('nothing to run completes at once', async () => {
    const outcome = await followThroughUpdate({
      commands: [],
      cwd: await consumer(),
      run: async () => {
        throw new Error('nothing should run');
      },
      progress: () => {},
    });
    expect(outcome).toEqual({ status: 'completed', steps: [], skipped: [] });
  });

  /*
   * The update is applied before follow-through runs, so a command's output volume never
   * fails it. The run is a subprocess because the relay writes to the process's own stderr.
   */
  test('a command with more output than the relay bound completes and its output is truncated with a notice', async () => {
    const root = await consumer();
    const flood = 5 * 1024 * 1024;
    const moduleUrl = pathToFileURL(
      path.resolve(import.meta.dir, '../src/consumer-update/follow-through.ts'),
    ).href;
    const script = `import {followThroughUpdate,shellCommandRunner} from ${JSON.stringify(moduleUrl)}; const outcome = await followThroughUpdate({commands:[${JSON.stringify(`head -c ${flood} /dev/zero | tr '\\0' x; echo done >&2`)}],cwd:${JSON.stringify(root)},run:shellCommandRunner({bunExecutable:process.execPath}),progress:()=>{}}); console.log(JSON.stringify(outcome));`;
    const { exitCode, stdout, stderr } = await runProcess(
      [process.execPath, '-e', script],
      process.cwd(),
    );
    expect(exitCode, stderr.slice(-400)).toBe(0);
    expect(JSON.parse(stdout).status).toBe('completed');
    expect(stderr.length).toBeLessThan(FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES + 1024);
    expect(stderr).toContain('follow-through output truncated');
  });

  /*
   * The verification is last and reads the pins; the policy before it does not. While a pin
   * remains only the verification waits, so rules the suite change made stale are not left for
   * the consumer to materialise by hand.
   */
  test('a pin left holds back the verification and nothing before it', () => {
    const next = ['bun run quality:plugins', 'bun run quality:extra', 'bun run verify'];
    expect(followThroughCommands({ nextCommands: next, staleReferences: 0 })).toEqual(
      next,
    );
    expect(followThroughCommands({ nextCommands: next, staleReferences: 2 })).toEqual([
      'bun run quality:plugins',
      'bun run quality:extra',
    ]);
    expect(
      followThroughCommands({ nextCommands: ['bun run verify'], staleReferences: 1 }),
    ).toEqual([]);
  });
});
