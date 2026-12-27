import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilModulePath } from '../../../../test/fixtures/until.ts';
import { admitRun } from '../src/run/admission.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { readNamedRunSnapshot } from '../src/run/named-run-observation.ts';

const roots = temporaryRoots();
const budget = { memoryMb: 7_168, cpuPercent: 200, scratchMb: 1_024 };

function startGate(root: string, argv: readonly string[]) {
  const args = [
    '--observe-only',
    '--label',
    'project-gate',
    '--kind',
    'test',
    '--',
    ...argv,
  ];
  const environment = { ...Bun.env };
  delete environment.DEVKIT_NAMED_RUN;
  delete environment.DEVKIT_NODE_RUN;
  return spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import { runNodePlaceCli } from ${JSON.stringify(import.meta.resolve('../src/node/run-place-cli.ts'))};
process.exit(await runNodePlaceCli(${JSON.stringify(args)}, { run: async () => {
  throw new Error('An observer must not ask for admission');
}, namedRunDirectory: ${JSON.stringify(path.join(root, 'runs'))} }));`,
    ],
    { cwd: root, env: environment, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  );
}

async function runs(root: string) {
  const snapshot = await readNamedRunSnapshot(path.join(root, 'runs'));
  if (snapshot.status !== 'ok') throw new Error(snapshot.reason);
  return snapshot.runs;
}

test('the gate stays visible from preparation through an independently admitted full-budget stage', async () => {
  const root = await roots('observed-gate-');
  const stateRoot = path.join(root, 'admissions');
  const stage = path.join(root, 'stage');
  const finish = path.join(root, 'finish');
  const started = path.join(root, 'prepare');
  await Bun.write(
    path.join(root, '.passport.json'),
    JSON.stringify({
      identity: { repositoryId: 'example/gate', project: 'example-gate' },
    }),
  );
  const payload = `
import { rename } from 'node:fs/promises';
import { admitRun } from ${JSON.stringify(import.meta.resolve('../src/run/admission.ts'))};
import { until } from ${JSON.stringify(untilModulePath)};
if (Bun.env.DEVKIT_NODE_RUN !== undefined) throw new Error('Parent holds a place');
const ready = ${JSON.stringify(started)};
await Bun.write(ready + '.tmp', JSON.stringify({
  parentId: Bun.env.DEVKIT_NAMED_RUN, argv: Bun.argv.slice(1),
}));
await rename(ready + '.tmp', ready);
await until(() => Bun.file(${JSON.stringify(stage)}).exists());
const admission = await admitRun({
  stateRoot: ${JSON.stringify(stateRoot)}, concurrentRuns: 1, label: 'required-stage',
  memory: { budget: ${JSON.stringify(budget)}, measureAvailableBytes: async () => ${budget.memoryMb * 1024 * 1024} },
});
if (admission.status !== 'admitted') throw new Error(admission.reason);
try {
  await until(() => Bun.file(${JSON.stringify(finish)}).exists());
} finally {
  await admission.release();
}
await Bun.stdin.text();
process.exit(23);`;
  const child = startGate(root, [
    process.execPath,
    '-e',
    payload,
    '--',
    '--stage',
    'a b',
  ]);
  const result = collectProcess(child);
  try {
    await until(() => Bun.file(started).exists());
    const prepared: unknown = await Bun.file(started).json();
    const initial = await runs(root);
    const [gate] = initial;
    if (!gate) throw new Error('The named gate is missing during preparation');
    expect(initial).toEqual([
      expect.objectContaining({
        projectId: 'example-gate',
        label: 'project-gate',
        parentId: null,
        pid: child.pid,
      }),
    ]);
    expect(prepared).toEqual({ parentId: gate.id, argv: ['--stage', 'a b'] });
    expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);

    await writeFile(stage, '');
    await until(async () => (await readRunAdmissions(stateRoot)).admissions.length === 1);
    expect((await readRunAdmissions(stateRoot)).admissions).toEqual([
      expect.objectContaining({ budget, label: 'required-stage' }),
    ]);
    expect(await runs(root)).toEqual([gate]);
    expect(
      await admitRun({ stateRoot, concurrentRuns: 1, label: 'competing-stage' }),
    ).toMatchObject({ status: 'refused', reason: 'run-admission-full' });

    await writeFile(finish, '');
    await until(async () => (await readRunAdmissions(stateRoot)).admissions.length === 0);
    expect(await runs(root)).toEqual([gate]);
    child.stdin.end();
    expect(await result).toEqual({
      exitCode: 23,
      stdout: '',
      stderr: expect.stringMatching(/^→ run time: \d+\.\d s, failed\n$/u),
    });
    expect(await runs(root)).toEqual([]);
  } finally {
    await stopProcessGroup(child);
  }
});

test.each([
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] satisfies [NodeJS.Signals, number][])(
  '%s returns the signal status and removes the named run',
  async (signal, exitCode) => {
    const root = await roots('observed-gate-signal-');
    const started = path.join(root, 'started');
    const child = startGate(root, [
      '/bin/sh',
      '-c',
      ': > "$1"; exec /bin/cat',
      'gate',
      started,
    ]);
    const result = collectProcess(child);
    try {
      await until(() => Bun.file(started).exists());
      expect(await runs(root)).toEqual([expect.objectContaining({ pid: child.pid })]);
      child.kill(signal);
      expect(await result).toEqual({ exitCode, stdout: '', stderr: '' });
      expect(await runs(root)).toEqual([]);
    } finally {
      await stopProcessGroup(child);
    }
  },
);

test('an admitted run stopped by SIGTERM returns 143 like an observed one', async () => {
  const root = await roots('admitted-run-signal-');
  const started = path.join(root, 'started');
  const args = [
    '--label',
    'project-suite',
    '--kind',
    'test',
    '--',
    '/bin/sh',
    '-c',
    ': > "$1"; exec /bin/cat',
    'suite',
    started,
  ];
  const environment = { ...Bun.env };
  delete environment.DEVKIT_NAMED_RUN;
  delete environment.DEVKIT_NODE_RUN;
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `import { runNodePlaceCli } from ${JSON.stringify(import.meta.resolve('../src/node/run-place-cli.ts'))};
import { runInNodePlace } from ${JSON.stringify(import.meta.resolve('../src/node/run-place-command.ts'))};
process.exit(await runNodePlaceCli(${JSON.stringify(args)}, { run: (input) => runInNodePlace({
  ...input,
  deps: { held: () => null, take: async () => ({ status: 'unmanaged' }), namedRunDirectory: ${JSON.stringify(path.join(root, 'runs'))} },
}) }));`,
    ],
    { cwd: root, env: environment, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  );
  const result = collectProcess(child);
  try {
    await until(() => Bun.file(started).exists());
    child.kill('SIGTERM');
    const { exitCode, stderr } = await result;
    expect({ exitCode, unhandled: stderr.includes('TerminalCommandSignal') }).toEqual({
      exitCode: 143,
      unhandled: false,
    });
    expect(await runs(root)).toEqual([]);
  } finally {
    await stopProcessGroup(child);
  }
});
