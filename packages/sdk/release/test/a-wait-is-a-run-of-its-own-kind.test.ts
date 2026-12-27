import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeRunHistory } from 'stitchdevkit/release/run-observation';
import { isProcessRunning } from 'stitchkit/process';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sweepExpiredRunProgress } from '../../src/run-progress-files.ts';
import { buildRemoteDevkitRunCommand } from '../src/node/remote-devkit-run.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';
import { readNodeRunProgress } from '../src/run/node-progress.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

/** `devkit run --kind wait` of one shell program, with its records in a folder of the test. */
async function waiting(deadline: number, script: string, flags: readonly string[] = []) {
  const root = await tempRoot('run-wait-');
  const args = [
    ...['--label', 'ci', '--kind', 'wait', '--project', 'example'],
    ...['--deadline', String(deadline), ...flags, '--', 'sh', '-c', script],
  ];
  const argv = [
    ...['bun', '-e'],
    `const { runNodePlaceCli } = await import(${JSON.stringify(CLI)});
     process.exit(await runNodePlaceCli(${JSON.stringify(args)}, { namedRunDirectory: ${JSON.stringify(path.join(root, 'named-runs'))} }));`,
  ] as const satisfies readonly [string, ...string[]];
  const progressRoot = path.join(root, 'run-progress');
  const record = async () => {
    const seen = await readNodeRunProgress({ progressRoot });
    if (seen.status !== 'ok') throw new Error(`${seen.reason}: ${seen.detail}`);
    expect(seen.unplannedFailures).toEqual([]);
    return seen.runs[0];
  };
  return { argv, root, progressRoot, record };
}

describe('a wait', () => {
  test('ends when what it waited for has happened, and is no part of the usual times', async () => {
    const { argv, root, progressRoot, record } = await waiting(60, 'echo seen');
    const { exitCode, stdout, stderr } = await runProcess(argv, root);
    expect(exitCode).toBe(0);
    expect(stdout).toBe('seen');
    expect(stderr).toContain('it takes no run place');
    expect(await record()).toMatchObject({
      kind: 'wait',
      label: 'ci',
      status: 'passed',
      completedSteps: 1,
      totalSteps: 1,
      failedStep: null,
    });
    expect(await readNodeRunHistory({ progressRoot })).toEqual([]);
  });

  test('that reached its deadline has expired, and all it started is stopped', async () => {
    const { argv, root, record } = await waiting(
      1,
      'sleep 600 & echo $! > child.pid; echo "2/3"; wait',
      [
        '--progress-match',
        '([0-9]+)/',
        '--progress-total',
        '3',
        '--progress-name',
        'job',
      ],
    );
    const { exitCode, stderr } = await runProcess(argv, root);
    expect(exitCode).toBe(124);
    expect(stderr).toContain('wait-expired: "ci" did not happen in 1 s with 2 of 3 done');
    const run = await record();
    expect(run).toMatchObject({
      status: 'expired',
      completedSteps: 2,
      failedStep: null,
      currentStep: null,
    });
    expect(run?.steps.map(({ status }) => status)).toEqual([
      'passed',
      'passed',
      'pending',
    ]);
    const child = Number(await readFile(path.join(root, 'child.pid'), 'utf8'));
    await until(() => !isProcessRunning(child));
  });

  test('expires also when its command answers the stop with 0', async () => {
    const { argv, root, record } = await waiting(
      1,
      'trap "exit 0" TERM; while :; do sleep 0.1; done',
    );
    expect((await runProcess(argv, root)).exitCode).toBe(124);
    expect((await record())?.status).toBe('expired');
  });

  test('whose command fails has failed with the code of the command', async () => {
    const { argv, root, record } = await waiting(60, 'exit 124');
    expect((await runProcess(argv, root)).exitCode).toBe(124);
    expect(await record()).toMatchObject({ status: 'failed', failedStep: 'ci' });
  });

  test('shows its deadline while it waits, in a folder an older DevKit passes over', async () => {
    const { argv, root, progressRoot, record } = await waiting(600, 'exec sleep 600');
    const child = spawnUnderTest([...argv], { cwd: root });
    await until(async () => (await record())?.currentStep != null);
    const run = await record();
    expect(run?.status).toBe('running');
    const left = Date.parse(run?.deadlineAt ?? '') - Date.parse(run?.startedAt ?? '');
    expect(Math.round(left / 10_000)).toBe(60);
    expect(run?.actor).toBeDefined();
    /* A name without a dot there is a record every DevKit of the node reads strictly. */
    expect((await readdir(progressRoot)).filter((name) => !name.startsWith('.'))).toEqual(
      [],
    );
    child.kill('SIGTERM');
    expect(await child.exited).toBe(143);
    expect((await record())?.status).toBe('aborted');
    await sweepExpiredRunProgress(progressRoot, {
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect(await readdir(path.join(progressRoot, '.waits'))).toEqual([]);
  });

  test('starts at once on a node whose only place is taken', async () => {
    const root = await tempRoot('run-wait-');
    const asked: string[] = [];
    const run = (...kind: string[]) =>
      runNodePlaceCli(['--label', 'ci', ...kind, '--project', 'example', '--', 'true'], {
        run: async ({ label }) => {
          asked.push(label);
          return { status: 'refused', message: 'run-admission-full: held by other' };
        },
        namedRunDirectory: path.join(root, 'named-runs'),
      });
    expect(await run('--kind', 'test')).toBe(75);
    expect(asked).toEqual(['ci']);
    expect(await run('--kind', 'wait', '--deadline', '60')).toBe(0);
    expect(asked).toEqual(['ci']);
  });
});

describe('the command line of a wait', () => {
  const parse = (...flags: string[]) =>
    parseRunArguments(['--label', 'ci', ...flags, '--', 'true']);

  test('has a deadline, and nothing that belongs to a run with a place', () => {
    expect(parse('--kind', 'wait', '--deadline', '90')).toMatchObject({
      kind: 'wait',
      deadlineSeconds: 90,
    });
    expect(() => parse('--kind', 'wait')).toThrow('wait-deadline-missing');
    expect(() => parse('--kind', 'test', '--deadline', '90')).toThrow('--deadline ends');
    for (const flag of [
      ['--observe-only'],
      ['--no-wait'],
      ['--wait', '5'],
      ['--memory-mb', '100'],
      ['--attempts', '2'],
      ['--compiler-memory-mb', '100'],
    ])
      expect(() => parse('--kind', 'wait', '--deadline', '90', ...flag)).toThrow(
        `so ${flag[0]} does not apply`,
      );
  });

  test('is refused for a command that is work', async () => {
    for (const script of ['bun test', 'cd app && tsc --noEmit']) {
      const { argv, root } = await waiting(60, script);
      const { exitCode, stderr } = await runProcess(argv, root);
      expect([exitCode, stderr]).toEqual([64, expect.stringContaining('wait-is-work')]);
    }
  });

  test('is the same on another machine', () => {
    const input = { command: 'true', label: 'ci', kind: 'wait' } as const;
    expect(buildRemoteDevkitRunCommand({ ...input, deadlineSeconds: 90 })).toContain(
      "'--deadline' '90'",
    );
    expect(() => buildRemoteDevkitRunCommand(input)).toThrow('deadlineSeconds');
    expect(() =>
      buildRemoteDevkitRunCommand({ ...input, deadlineSeconds: 90, waitSeconds: 5 }),
    ).toThrow('takes no place');
  });
});
