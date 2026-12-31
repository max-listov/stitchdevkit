import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { keepRunTime, type RunTime, RunTimeSchema } from '../../src/run-times.ts';
import { DevkitTaskOutputSchema } from '../src/task-answer.ts';
import { checkInstant } from '../src/task-check.ts';
import { FIRST, owner, taskBacklog } from './fixtures/task-backlog.ts';

/*
 * Tasks whose code was written stood in work beside those being written, because one run checks them all and
 * its result reached each of them by hand, or did not.
 */

const RUN_CLI = path.resolve(import.meta.dir, '../../release/src/node/run-place-cli.ts');

/** A task taken into work with its plan done, so only the acceptance is open. */
async function written() {
  const at = await taskBacklog();
  await at.create('one');
  await at.task(FIRST, 'take', 'one');
  await at.task(FIRST, 'tick', 'one', 'p1', '`body.md`', 'p2', '`body.md`');
  const list = async () =>
    DevkitTaskOutputSchema.parse(
      JSON.parse((await at.task(FIRST, 'list', '--json')).said),
    ).tasks.map(({ stage, work }) => ({ stage, work }));
  /** The record a run leaves, on sources taken so many seconds after the task was written. */
  const ran = async (
    label: string,
    secondsAfter: number,
    steps: Record<string, 'passed' | 'failed' | 'skipped'>,
    more: Partial<RunTime> = {},
  ) => {
    const text = await at.read('in-progress');
    const since = checkInstant(/since: (.+)/.exec(text)?.[1] ?? '') ?? 0;
    const taken = new Date(since + secondsAfter * 1_000).toISOString();
    const failed = Object.entries(steps).find(([, status]) => status === 'failed');
    const run = RunTimeSchema.parse({
      schema: 'run-time/v1',
      id: crypto.randomUUID(),
      label,
      project: 'example',
      kind: 'build',
      status: failed === undefined ? 'passed' : 'failed',
      startedAt: taken,
      finishedAt: new Date(since + 600_000 + secondsAfter * 1_000).toISOString(),
      durationMs: 600_000,
      failedStep: failed?.[0] ?? null,
      steps: Object.entries(steps).map(([name, status], index) => ({
        name,
        wave: index + 1,
        status,
        startedAt: taken,
        finishedAt: taken,
        durationMs: 0,
      })),
      stepsJudged: true,
      ...more,
    });
    await keepRunTime(at.progressRoot, run, 'private');
    return run;
  };
  const settle = async () => (await at.task(FIRST, 'settle')).said;
  return { ...at, list, ran, settle };
}

test('a run writes its result into the task that waits for it, green and red', async () => {
  const { root, task, list, read, places, checked } = await written();
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'writing' }]);
  const run = (exitCode: number, script: string) =>
    runProcess(
      [
        process.execPath,
        '-e',
        `const { runNodePlaceCli } = await import(${JSON.stringify(RUN_CLI)});
         process.exit(await runNodePlaceCli(${JSON.stringify([
           ...['--label', 'app-check', '--kind', 'build', '--observe-only'],
           ...['--progress-match', '^end', '--progress-steps', 'names,freeze'],
           ...['--progress-failed', 'FAILED'],
           ...['--', 'sh', '-c', `${script}; exit ${exitCode}`],
         ])}, { namedRunDirectory: ${JSON.stringify(path.join(root, '../named-runs'))} }));`,
      ],
      root,
      { environmentWith: owner },
    );
  const ask = async () => {
    const asked = await task(
      FIRST,
      ...['check', 'one', '--run', 'app-check', '--parts', 'freeze'],
    );
    expect(asked.exitCode).toBe(0);
    const since = checkInstant(/since: (.+)/.exec(await read('in-progress'))?.[1] ?? '');
    /* A run that starts in the second of the last edit may have read the tree before it. */
    await until(() => since !== null && Date.now() >= since);
  };
  await ask();
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'checking' }]);
  expect((await checked()).exitCode).toBe(0);

  const red = await run(3, 'echo end; echo FAILED; echo end');
  expect(red.exitCode).toBe(3);
  expect(red.stderr).toContain('one.md is returned: a run it waited for failed');
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'returned' }]);
  expect(await read('in-progress')).toContain('- [ ] Both read one file.');
  expect(await read('in-progress')).toMatch(/failed: .*app-check.*\(freeze\) failed, /);
  expect((await checked()).exitCode).toBe(0);

  await ask();
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'checking' }]);
  const green = await run(0, 'echo end; echo end');
  expect(green.stderr).toContain('one.md is done');
  expect(await places()).toEqual({ done: ['one.md'] });
  const closed = await read('done');
  expect(closed).toMatch(
    /- \[x\] Both read one file\.\n {2}Verified: `app-check` \(freeze\) passed, \d{4}-\d\d-\d\d \d\d:\d\d [+-]\d\d:\d\d, `[0-9a-f-]{36}`\n/,
  );
  expect(closed).not.toContain('checked-by');
  expect(closed.match(/- role: /g)).toHaveLength(2);
  const report = await checked();
  expect(`${report.stdout}${report.stderr}`).toContain('✅ backlog contract');
});

test('a task answers for its own parts of a run and for sources that have its code', async () => {
  const { task, ran, settle, list } = await written();
  await task(FIRST, 'check', 'one', '--run', 'app', '--parts', 'names,look');
  await ran('app', -1, { names: 'passed', look: 'passed' });
  expect(await settle()).toContain('no run of it has ended on sources that new');
  /* The run began later, on a build made before the task was written. */
  const older = new Date(Date.now() - 3_600_000).toISOString();
  await ran('app', 60, { names: 'passed', look: 'passed' }, { sourcesAt: older });
  expect(await settle()).toContain('no run of it has ended on sources that new');
  await ran('app', 61, { names: 'passed', look: 'skipped', freeze: 'failed' });
  expect(await settle()).toContain('app: part-not-reached');
  await ran('app', 62, { names: 'passed', freeze: 'passed' });
  expect(await settle()).toContain('app: no-such-part: look');
  const red = { names: 'passed', look: 'passed', freeze: 'failed' } as const;
  await ran('app', 63, red, { stepsJudged: false });
  expect(await settle()).toContain('app: parts-not-judged');
  await ran('app', 64, { names: 'passed', look: 'passed' }, { project: 'another' });
  await ran(
    'app',
    65,
    { names: 'passed', look: 'passed' },
    { status: 'aborted', stepsJudged: false },
  );
  expect(await settle()).toContain('app: parts-not-judged');
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'checking' }]);
  /* Another's part is red, and this task is proven all the same. */
  await ran('app', 66, red);
  expect(await settle()).toContain('one.md is done');
});

test('an item two runs prove is closed by the second, and both are its evidence', async () => {
  const { task, ran, settle, read, checked } = await written();
  await task(FIRST, 'check', 'one', '--run', 'desktop');
  await task(FIRST, 'check', 'one', '--run', 'phone');
  await ran('desktop', 1, {});
  expect(await settle()).toContain('one.md waits for the other runs');
  expect(await settle()).not.toContain('desktop` passed');
  expect(await read('in-progress')).toContain('- [ ] Both read one file.');
  expect((await checked()).exitCode).toBe(0);
  await ran('phone', 2, {});
  expect(await settle()).toContain('one.md is done');
  expect(await read('done')).toMatch(/Verified: `desktop` passed, .*; `phone` passed, /);
  expect(await settle()).toBe('no task waits for a run');
});

test('a run of a copy of the tree tells the tasks of the project it names', async () => {
  const { root, task, places, read } = await written();
  await task(FIRST, 'check', 'one', '--run', 'app');
  const since = checkInstant(/since: (.+)/.exec(await read('in-progress'))?.[1] ?? '');
  await until(() => since !== null && Date.now() >= since);
  const above = path.dirname(root);
  const copy = path.join(above, '../copy-of-the-tree');
  const node = path.join(above, 'node');
  await mkdir(copy, { recursive: true });
  await mkdir(path.join(node, 'etc/stitch'), { recursive: true });
  await writeFile(path.join(node, 'etc/stitch/projects'), `${above}\n`);
  const run = (project: string) =>
    runProcess(
      [
        process.execPath,
        '-e',
        `const { runNodePlaceCli } = await import(${JSON.stringify(RUN_CLI)});
         process.exit(await runNodePlaceCli(${JSON.stringify([
           ...['--label', 'app', '--kind', 'build', '--observe-only'],
           ...['--project', project, '--', 'true'],
         ])}, { namedRunDirectory: ${JSON.stringify(path.join(above, 'named-runs'))} }));`,
      ],
      copy,
      { environmentWith: { ...owner, DEVKIT_NODE_ROOT: node } },
    );
  const unknown = await run('nobody');
  expect(unknown.exitCode).toBe(0);
  expect(unknown.stderr).toContain(
    `task-project-not-found: nobody is not in ${copy}, and ${above} has no checkout of it`,
  );
  expect(await places()).toEqual({ 'in-progress': ['one.md'] });
  const told = await run('example');
  expect(told.exitCode).toBe(0);
  expect(told.stderr).toContain('one.md is done');
  expect(await places()).toEqual({ done: ['one.md'] });
});

test('the parts of a check may pass in several runs of one delivery, and of no other', async () => {
  const { task, ran, settle, read } = await written();
  const [delivery, other] = [crypto.randomUUID(), crypto.randomUUID()];
  const of = (id: string) => ({ deliveries: [id] });
  await task(FIRST, 'check', 'one', '--run', 'app', '--parts', 'speech,notch,settings');
  await ran('app', -1, { settings: 'passed' }, of(delivery));
  await ran('app', 1, { settings: 'passed' }, of(other));
  await ran('app', 2, { settings: 'passed' });
  const first = await ran('app', 3, { speech: 'passed', notch: 'skipped' }, of(delivery));
  const second = await ran('app', 4, { notch: 'passed' }, of(delivery));
  expect(await settle()).toContain('app: no-such-part: speech, settings');
  /* What failed is asked of the newest run that reached it. */
  await ran('app', 5, { settings: 'failed' }, of(delivery));
  const third = await ran('app', 6, { settings: 'passed' }, of(delivery));
  expect(await settle()).toContain('one.md is done');
  const ids = [third, second, first].map(({ id }) => `\`${id}\``).join(', ');
  expect(await read('done')).toMatch(
    new RegExp(`Verified: \`app\` \\(speech, notch, settings\\) passed, .*, ${ids}\n`),
  );
});

test('a part that failed in one run of a delivery returns the task', async () => {
  const { task, ran, settle, read } = await written();
  const deliveries = [crypto.randomUUID()];
  await task(FIRST, 'check', 'one', '--run', 'app', '--parts', 'speech,notch');
  await ran('app', 1, { speech: 'failed' }, { deliveries });
  await ran('app', 2, { notch: 'passed' }, { deliveries });
  expect(await settle()).toContain('one.md is returned');
  expect(await read('in-progress')).toMatch(/failed: .*\(speech\) failed, /);
});

test('an item closed by hand waits for no run', async () => {
  const { task, list, tasks, read } = await written();
  await task(FIRST, 'check', 'one', '--run', 'app');
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'checking' }]);
  const [name = ''] = await readdir(path.join(tasks, 'in-progress'));
  const file = path.join(tasks, 'in-progress', name);
  const waiting = await readFile(file, 'utf8');
  await writeFile(file, waiting.replace('- [ ] Both read', '- [x] Both read'));
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'writing' }]);
  await writeFile(file, waiting);
  expect((await task(FIRST, 'tick', 'one', 'a1', '`body.md`')).exitCode).toBe(0);
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'writing' }]);
  expect(await read('in-progress')).not.toContain('checked-by');
});

test('what waits for no run stays open, and a check nobody can read is named', async () => {
  const { task, create, ran, settle, list, tasks, read, checked } = await written();
  await task(FIRST, 'done', 'one');
  const early = await task(FIRST, 'check', 'one', '--run', 'app', '--item', 'p1');
  expect(early.said).toContain('task-item-not-open: p1');
  expect((await task(FIRST, 'check', 'one')).exitCode).toBe(2);
  await create('two');
  expect((await task(FIRST, 'check', 'two', '--run', 'app')).said).toContain(
    'task-not-in-work',
  );

  await task(FIRST, 'check', 'one', '--run', 'app');
  const [name = ''] = await readdir(path.join(tasks, 'in-progress'));
  const file = path.join(tasks, 'in-progress', name);
  /* An item is found by its words when others were written before it. */
  await writeFile(
    file,
    (await readFile(file, 'utf8')).replace(
      '- [ ] Both read',
      '- [ ] A new one.\n- [ ] Both read',
    ),
  );
  expect(await list()).toEqual([{ stage: 'in-progress', work: 'writing' }]);
  await ran('app', 1, {});
  expect(await settle()).toContain('is proven by its runs and has other items open');
  expect(await read('in-progress')).toContain(
    '- [ ] A new one.\n- [x] Both read one file.',
  );

  await writeFile(
    file,
    (await readFile(file, 'utf8')).replace(
      'status: in-progress\n',
      'status: in-progress\nchecked-by:\n  - run: app\n    since: yesterday\n',
    ),
  );
  const report = await checked();
  expect(`${report.stdout}${report.stderr}`).toContain('task-check-invalid');
  expect(report.exitCode).toBe(1);
});
