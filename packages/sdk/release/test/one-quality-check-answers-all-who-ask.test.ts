import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { QUALITY_COMMANDS } from '../../quality/src/quality-operations.ts';
import { runQualityCli } from '../../quality/src/semantic-cli.ts';
import { type QualityCheckRun, runQualityCheck } from '../src/node/quality-check-run.ts';

/*
 * Five checks of one unchanged tree ran in three minutes from two sessions, beside the suite the line of the node
 * had let through alone.
 */

const tempRoot = temporaryRoots();

async function checkout() {
  const root = await tempRoot('shared-check-');
  const cwd = path.join(root, 'tree');
  await mkdir(cwd);
  await writeFile(path.join(cwd, 'a.ts'), 'export const a = 1;\n');
  await requireProcess(['git', 'init', '-q'], cwd);
  await requireProcess(['git', 'add', '.'], cwd);
  let started = 0;
  const placed: string[] = [];
  /** One call of the command; `during` holds the check until the test lets it end. */
  const ask = (
    options: { during?: Promise<void>; inside?: boolean; exitCode?: number } = {},
  ) => {
    const said: string[] = [];
    const counts: unknown[] = [];
    const run: QualityCheckRun = {
      args: [],
      cwd,
      project: 'example',
      environment: { XDG_CACHE_HOME: path.join(root, 'cache') },
      onStepOutput: (output) => counts.push(output),
      out: (line) => said.push(line),
      err: (line) => said.push(`! ${line}`),
      check: async ({ out, err, onStepOutput }) => {
        started += 1;
        const number = started;
        out(`check ${number}`);
        await options.during;
        err(`finding of ${number}`);
        onStepOutput({ passed: number });
        return options.exitCode ?? 0;
      },
      deps: {
        inside: async () => options.inside ?? false,
        place: {
          held: () => null,
          disk: null,
          namedRunDirectory: path.join(root, 'runs'),
          ambientEnvironment: {},
          take: async ({ label, kind }) => {
            placed.push(`${label} ${kind}`);
            return { status: 'unmanaged' };
          },
        },
      },
    };
    return { said, counts, ended: runQualityCheck(run) };
  };
  return { cwd, ask, placed, started: () => started };
}

test('who asks during the check of the same tree gets its words, its counts and its code', async () => {
  const { ask, placed, started } = await checkout();
  const end = Promise.withResolvers<void>();
  const first = ask({ during: end.promise, exitCode: 1 });
  await until(() => started() === 1);
  const others = [ask(), ask()];
  await until(() => others.every(({ said }) => said.length === 1));
  for (const { said } of others)
    expect(said[0]).toStartWith('! → this tree is being checked already, by PID ');
  end.resolve();
  expect(await first.ended).toBe(1);
  for (const { ended, said, counts } of others) {
    expect(await ended).toBe(1);
    expect(said.slice(1)).toEqual(['check 1', '! finding of 1']);
    expect(counts).toEqual([{ passed: 1 }]);
  }
  expect(started()).toBe(1);
  expect(placed).toEqual(['quality-check quality']);
});

test('a tree edited while it was checked is checked again, and an answer is not kept for later', async () => {
  const { cwd, ask, started } = await checkout();
  const end = Promise.withResolvers<void>();
  const first = ask({ during: end.promise });
  await until(() => started() === 1);
  const second = ask();
  await until(() => second.said.length === 1);
  await writeFile(path.join(cwd, 'a.ts'), 'export const a = 2;\n');
  end.resolve();
  await Promise.all([first.ended, second.ended]);
  expect(started()).toBe(2);
  expect(second.said).toContain('check 2');
  /* The tree is still the one the second check judged, but that check had ended before this question. */
  await ask().ended;
  expect(started()).toBe(3);
});

test('inside a run the check starts at once: the one it would wait for may stand behind that run', async () => {
  const { ask, placed, started } = await checkout();
  const end = Promise.withResolvers<void>();
  const outside = ask({ during: end.promise });
  await until(() => started() === 1);
  const inside = ask({ inside: true });
  expect(await inside.ended).toBe(0);
  expect(inside.said).toEqual(['check 2', '! finding of 2']);
  expect(placed).toHaveLength(1);
  end.resolve();
  await outside.ended;
});

/** A place whose wrapper is a program of the test: it stands for the check in its own process. */
async function placed(program: string) {
  const root = await tempRoot('placed-check-');
  const entry = path.join(root, 'check.ts');
  await writeFile(entry, program);
  await requireProcess(['git', 'init', '-q'], root);
  const said: string[] = [];
  const counts: unknown[] = [];
  const interrupts = new Set<() => void>();
  let released = 0;
  const ended = runQualityCheck({
    args: [],
    cwd: root,
    project: 'example',
    environment: { XDG_CACHE_HOME: path.join(root, 'cache') },
    onStepOutput: (output) => counts.push(output),
    out: (line) => said.push(line),
    err: (line) => said.push(`! ${line}`),
    check: () => Promise.reject(new Error('the check has a process of its own')),
    deps: {
      inside: async () => false,
      place: {
        held: () => null,
        disk: null,
        ambientEnvironment: Bun.env,
        interrupts: {
          on: (listener) => interrupts.add(listener),
          off: (listener) => interrupts.delete(listener),
        },
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [process.execPath, entry],
          memoryMb: null,
          release: async () => {
            released += 1;
          },
        }),
      },
    },
  });
  return {
    said,
    counts,
    ended,
    interrupt: () => {
      for (const listener of interrupts) listener();
    },
    released: () => released,
  };
}

test('in its place the check is a process of its own, and its lines, counts and code come through', async () => {
  const { said, counts, ended, released } = await placed(`
    await Bun.write(process.env.DEVKIT_QUALITY_CHECK_COUNTS, JSON.stringify({ passed: 3 }));
    process.stdout.write('one\\ntwo');
    process.exit(4);
  `);
  expect(await ended).toBe(4);
  expect(said.filter((line) => !line.startsWith('! →'))).toEqual(['one', 'two']);
  expect(counts).toEqual([{ passed: 3 }]);
  expect(released()).toBe(1);
});

test('an interrupted check gives its place back and ends as interrupted, not as red', async () => {
  const { said, counts, ended, interrupt, released } = await placed(`
    console.log('started');
    setInterval(() => {}, 1_000);
  `);
  await until(() => said.includes('started'));
  interrupt();
  expect(await ended).toBe(130);
  expect(said).toContain('! interrupted: the tree was not checked to the end');
  expect(counts).toEqual([]);
  expect(released()).toBe(1);
});

test('every operation of quality answers --help and does nothing', async () => {
  const cwd = await tempRoot('quality-help-');
  for (const operation of QUALITY_COMMANDS) {
    const said: string[] = [];
    const say = (line: string) => said.push(line);
    const exitCode = await runQualityCli([operation, '--help'], {
      cwd,
      environment: {},
      out: say,
      err: say,
    });
    expect([operation, exitCode]).toEqual([operation, 0]);
    expect(said.join('\n')).toContain(`Usage: devkit quality ${operation}`);
    expect(said.join('\n')).not.toContain('declares no');
  }
});
