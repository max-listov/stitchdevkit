import { expect, test } from 'bun:test';
import { cp, mkdir, utimes } from 'node:fs/promises';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { runBatchCli } from '../src/run/batch-cli.ts';
import { bareCompilerRefusal, guardHookRefusal } from '../src/run/command-guard.ts';
import {
  type NodeQueueSnapshot,
  NodeQueueSnapshotSchema,
} from '../src/run/node-queue.ts';
import { readRunBatches } from '../src/run/run-batch.ts';
import { batchVerdict } from '../src/run/run-batch-rule.ts';
import { writeRunRaises } from '../src/run/run-raises.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * Twelve sessions wrote in one tree and each proved its own change: 80 hours in the line for 13 hours of
 * work. A rule in words held nobody back, so the line itself refuses them.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
const BATCH_CLI = path.resolve(import.meta.dir, './fixtures/batch-command.ts');
const LEAD = 'host-a:lead';
const WRITER = 'host-a:writer';
const STAYS = 'setInterval(() => {}, 1_000)';

async function stage(places: number) {
  const nodeRoot = await tempRoot('devkit-batch-node-');
  const stateRoot = await stageRunQueue(nodeRoot, places);
  const tree = async (name: string, repositoryId: string, project: string) => {
    const directory = path.join(nodeRoot, name);
    await mkdir(directory);
    await Bun.write(
      path.join(directory, '.passport.json'),
      JSON.stringify({ identity: { repositoryId, project } }),
    );
    return directory;
  };
  const app = await tree('app', 'owner/app', 'app');
  const other = await tree('other', 'owner/other', 'other');
  const copy = path.join(nodeRoot, 'copy-of-app');
  await cp(app, copy, { recursive: true });
  const envOf = (address: string) =>
    Object.fromEntries(
      Object.entries({
        ...Bun.env,
        [NODE_ROOT_ENVIRONMENT]: nodeRoot,
        [NODE_RUN_ENVIRONMENT]: undefined,
        [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
        [RUN_PROGRESS_ENVIRONMENT]: undefined,
        STITCHMUX_SESSION_ID: undefined,
        DEVKIT_ACTOR: `harness=Test,address=${address}`,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  const argvOf = (
    label: string,
    script: string,
    more: readonly string[] = [],
  ): [string, ...string[]] => [
    process.execPath,
    ...['--no-env-file', RUN_CLI, '--label', label, '--kind', 'test'],
    ...more,
    ...['--', process.execPath, '-e', script],
  ];
  const run = (
    address: string,
    cwd: string,
    label: string,
    script = '',
    more: readonly string[] = ['--wait', '120'],
  ) => runProcess(argvOf(label, script, more), cwd, { environment: envOf(address) });
  const start = (address: string, cwd: string, label: string) =>
    spawnUnderTest(argvOf(label, STAYS, ['--wait', '120']), {
      cwd,
      env: envOf(address),
      stdout: 'ignore',
      stderr: 'ignore',
    });
  const batch = (address: string, cwd: string, ...args: string[]) =>
    runProcess([process.execPath, '--no-env-file', BATCH_CLI, ...args], cwd, {
      environment: envOf(address),
    });
  const queue = async (): Promise<Extract<NodeQueueSnapshot, { status: 'ok' }>> => {
    const said = await runProcess(
      [process.execPath, '--no-env-file', QUEUE_CLI, 'show', '--json'],
      nodeRoot,
      { environment: envOf(LEAD) },
    );
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  return { nodeRoot, stateRoot, app, other, copy, run, start, batch, queue };
}

const labels = (runs: readonly { label: string }[]) => runs.map(({ label }) => label);

test('only the lead gets a place in the repository of the batch, in every copy of its tree', async () => {
  const { app, other, copy, run, batch, queue } = await stage(4);
  const opened = await batch(
    LEAD,
    app,
    ...['open', '--open-to-all', 'types', '--list', 'checks.md'],
  );
  expect(opened.exitCode, opened.stderr).toBe(0);

  const [writer, fromCopy, lead, common, observed, stranger] = await Promise.all([
    run(WRITER, app, 'build'),
    run(WRITER, copy, 'build'),
    run(LEAD, copy, 'build'),
    run(WRITER, app, 'types'),
    run(WRITER, app, 'own-test', '', ['--observe-only']),
    run(WRITER, other, 'build'),
  ]);
  for (const refused of [writer, fromCopy]) {
    expect(refused.exitCode).toBe(75);
    expect(refused.stderr).toContain(
      `run-batch-lead-only: owner/app is written by several sessions, and only ${LEAD} starts what takes a place; this run is of ${WRITER}.`,
    );
    expect(refused.stderr).toContain('Open to every session: types.');
    expect(refused.stderr).toContain('Write what has to be checked into checks.md');
    expect(refused.stderr).not.toContain('waiting for a run place');
  }
  for (const goes of [lead, common, observed, stranger])
    expect(goes.exitCode, goes.stderr).toBe(0);

  const shown = await queue();
  expect(
    shown.batches?.map(({ repository, lead: { address } }) => [repository, address]),
  ).toEqual([['owner/app', LEAD]]);
  expect(renderNodeQueue(shown).join('\n')).toContain(
    `batch of owner/app: led by ${LEAD} since`,
  );

  const taken = await batch(WRITER, app, 'close');
  expect(taken.exitCode).toBe(1);
  expect(taken.stderr).toContain(
    `run-batch-of-another-lead: the batch of owner/app is led by ${LEAD}`,
  );
  expect((await batch(LEAD, app, 'close')).exitCode).toBe(0);
  expect((await run(WRITER, app, 'build')).exitCode).toBe(0);
}, 120_000);

test('a second run of the same label is refused while the first waits, and a writer in the line leaves it', async () => {
  const { app, copy, run, start, batch, queue } = await stage(1);
  const works = start(LEAD, app, 'stands');
  const running = [works];
  try {
    await until(async () => (await queue()).holders.length === 1, 45_000);
    const early = run(WRITER, app, 'early');
    await until(async () => labels((await queue()).waiters).includes('early'), 45_000);
    expect((await batch(LEAD, app, 'open')).exitCode).toBe(0);
    const left = await early;
    expect(left.exitCode).toBe(75);
    expect(left.stderr).toContain('run-batch-lead-only:');

    running.push(start(LEAD, app, 'suite'));
    await until(async () => labels((await queue()).waiters).includes('suite'), 45_000);
    const second = await run(LEAD, copy, 'suite', '1');
    expect(second.exitCode).toBe(75);
    expect(second.stderr).toContain(
      'run-batch-same-run-waits: "suite" of owner/app waits already',
    );
    expect(labels((await queue()).waiters)).toEqual(['suite']);
    /* A part of another name stands behind it. */
    running.push(start(LEAD, app, 'suite-2'));
    await until(async () => (await queue()).waiters.length === 2, 45_000);
  } finally {
    for (const one of running) one.kill('SIGTERM');
    await Promise.all(running.map((one) => one.exited));
  }
}, 180_000);

test('heavy work of another project waits for the common checks, and a raised one does not', async () => {
  const { stateRoot, app, other, run, start, batch, queue } = await stage(3);
  await batch(LEAD, app, 'open');
  expect(
    (await batch(LEAD, app, 'check', '--until', '2099-01-01T10:00:00Z')).exitCode,
  ).toBe(0);
  const works = start(LEAD, app, 'suite');
  const running = [works];
  try {
    await until(async () => (await queue()).holders.length === 1, 45_000);
    const refused = await run(WRITER, other, 'measure', '', ['--no-wait']);
    expect(refused.exitCode).toBe(75);
    expect(refused.stderr).toContain(
      `run-batch-checks: the common checks of owner/app run on this machine, led by ${LEAD}, about until 2099-01-01T10:00:00.000Z; heavy work of others starts after them`,
    );
    const word = ['--memory-mb', '1', '--out-of-turn', 'now', '--source', 'message-1'];
    const raised = await run(WRITER, other, 'urgent', '', word);
    expect(raised.exitCode, raised.stderr).toBe(0);

    const waits = run(WRITER, other, 'measure');
    await until(async () => labels((await queue()).waiters).includes('measure'), 45_000);
    /* A common check passes the one that waited before it. */
    expect((await run(LEAD, app, 'next-check')).exitCode).toBe(0);
    expect(labels((await queue()).waiters)).toEqual(['measure']);
    works.kill('SIGTERM');
    await works.exited;
    /* The end of a check keeps the others for ten minutes; they are over here. */
    const [open] = await readRunBatches(stateRoot);
    const mark = path.join(stateRoot, 'run-places', `batch-check-${open?.id}`);
    await until(async () => await Bun.file(mark).exists(), 45_000);
    expect(labels((await queue()).waiters)).toEqual(['measure']);
    const past = new Date(Date.now() - 11 * 60_000);
    const file = path.join(stateRoot, 'run-batches.json');
    const said = (await Bun.file(file).text()).replace(
      /"startedAt": "[^"]+"/,
      `"startedAt": "${past.toISOString()}"`,
    );
    await Bun.write(file, said);
    await utimes(mark, past, past);
    const ended = await waits;
    expect(ended.exitCode, ended.stderr).toBe(0);
  } finally {
    for (const one of running) one.kill('SIGTERM');
    await Promise.all(running.map((one) => one.exited));
  }
}, 180_000);

test('who waits for the common checks: not a raised run, a short one, or a label open to every session', async () => {
  const { stateRoot, app, other, batch } = await stage(1);
  await batch(LEAD, app, 'open', '--open-to-all', 'types');
  await batch(LEAD, app, 'check');
  const verdict = async (
    cwd: string,
    label: string,
    { outOfTurn = false, isShort = false } = {},
  ) => {
    const project = path.basename(cwd);
    return await batchVerdict(
      stateRoot,
      { label, project, cwd, outOfTurn },
      {
        waitId: undefined,
        by: async () => ({ address: WRITER, sessionId: null, isPerson: false }),
        isShort: async () => isShort,
      },
    );
  };
  const goes = { status: 'asks' as const, check: null };
  expect(await verdict(app, 'types')).toEqual(goes);
  expect((await verdict(app, 'suite')).status).toBe('refused');
  expect((await verdict(other, 'suite')).status).toBe('waits');
  expect(await verdict(other, 'suite', { outOfTurn: true })).toEqual(goes);
  expect(await verdict(other, 'suite', { isShort: true })).toEqual(goes);
  await writeRunRaises(stateRoot, {
    schema: 'run-raises/v1',
    raises: [
      {
        id: crypto.randomUUID(),
        target: { kind: 'project', project: 'other' },
        reason: 'it goes first today',
        source: null,
        actor: null,
        raisedAt: new Date().toISOString(),
        until: '2099-01-01T10:00:00.000Z',
      },
    ],
    lifted: [],
  });
  expect(await verdict(other, 'suite')).toEqual(goes);

  /* The lead's common check goes first, and one with an open label is nobody's common check. */
  const [open] = await readRunBatches(stateRoot);
  const lead = {
    waitId: undefined,
    by: async () => ({ address: LEAD, sessionId: null, isPerson: false }),
    isShort: async () => false,
  };
  const run = { project: 'app', cwd: app, outOfTurn: false };
  expect(await batchVerdict(stateRoot, { ...run, label: 'suite' }, lead)).toMatchObject({
    status: 'asks',
    check: { id: open?.id },
  });
  expect(await batchVerdict(stateRoot, { ...run, label: 'types' }, lead)).toEqual(goes);
});

test('an open batch is changed by its lead, a person or the word of one, and a batch nobody can read is refused', async () => {
  const { nodeRoot, stateRoot, app, run, batch } = await stage(1);
  await batch(LEAD, app, 'open', '--stop-at', '2099-01-01T10:00:00Z');
  expect((await batch(WRITER, app, 'open')).exitCode).toBe(1);
  expect((await batch(WRITER, app, 'open', '--source', 'message-2')).exitCode).toBe(0);
  const [taken] = await readRunBatches(stateRoot);
  expect(taken).toMatchObject({
    lead: { address: WRITER },
    stopAt: '2099-01-01T10:00:00.000Z',
  });
  const out: string[] = [];
  const outside = await runBatchCli(['close'], {
    cwd: nodeRoot,
    environment: {},
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    profileFile: path.join(nodeRoot, 'absent', 'profile.json'),
  });
  expect([outside, out[0]]).toEqual([
    1,
    'run-queue-unmanaged: this machine declares no run places, so a batch holds nobody',
  ]);
  await Bun.write(path.join(stateRoot, 'run-batches.json'), '{}');
  const unread = await run(LEAD, app, 'build');
  expect(unread.exitCode).not.toBe(0);
  expect(unread.stderr).toContain('run-batches-unreadable');
}, 120_000);

test('a bare compiler does not start where the types are checked in common', async () => {
  const root = await tempRoot('devkit-bare-compiler-');
  const tree = path.join(root, 'tree');
  await Bun.write(path.join(tree, 'scripts', 'typecheck.ts'), '');
  await mkdir(path.join(tree, 'packages', 'one'), { recursive: true });
  await mkdir(path.join(root, 'plain'));
  const asked = (command: string, cwd = tree) => bareCompilerRefusal(command, cwd);
  for (const command of [
    'tsc --noEmit',
    'bunx tsc -p tsconfig.json',
    'cd packages/one && npx tsc',
    './node_modules/.bin/tsc --noEmit | tail -5',
    'FOO=1 timeout 60 bun x tsgo',
  ])
    expect(await asked(command), command).toContain(
      `run \`bun scripts/typecheck.ts\` in ${tree} and not ts`,
    );
  for (const command of [
    'bun scripts/typecheck.ts',
    'tsc --version',
    'rg tsc packages',
    'cd ../plain && tsc --noEmit',
  ])
    expect(await asked(command), command).toBeNull();
  expect(await asked('tsc', path.join(root, 'plain'))).toBeNull();
  const hook = (tool_input: object) => JSON.stringify({ cwd: tree, tool_input });
  expect(await guardHookRefusal(hook({ command: 'tsc' }), root)).toContain(
    'run-bare-compiler',
  );
  expect(await guardHookRefusal(hook({ file_path: 'a.ts' }), root)).toBeNull();
  const guard = await runProcess(
    [process.execPath, '--no-env-file', RUN_CLI, 'guard'],
    root,
    { stdin: new TextEncoder().encode(hook({ command: 'tsc' })) },
  );
  expect(guard.exitCode).toBe(2);
});
