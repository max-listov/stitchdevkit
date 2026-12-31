import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { inspectDeclaredRequirements } from '../src/declared-requirements.ts';
import { runDocCli } from '../src/doc-cli.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import { CLI, FIRST, owner, RULES, taskBacklog } from './fixtures/task-backlog.ts';

const REQUIRED = {
  section: 'origin',
  since: '2026-01-01 00:00 +00:00',
  reason: 'who asked',
};
const NAMED = ['--title', 'Keep one format', '--category', 'improvement'];
const DESCRIBED = ['--description', 'Two readers disagree.', '--priority', 'normal'];

/** A backlog that requires sections, and a task of the given text laid into it by hand. */
async function requiring(...requiredSections: readonly object[]) {
  const backlog = await taskBacklog('own-private', {
    ...RULES,
    ...(requiredSections.length === 0 ? {} : { requiredSections }),
  });
  const { root, tasks, task } = backlog;
  const lay = async (
    stage: string,
    text: string,
    { created = '2026-06-01 10:00 +00:00', name = 'by-hand' } = {},
  ) => {
    const file = path.join(tasks, stage, `2026-06-01-${name}.md`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      [
        '---',
        'title: Laid by hand',
        'description: A task somebody wrote without a command.',
        `status: ${stage}`,
        `created: ${created}`,
        `updated: ${created}`,
        ...(stage === 'done' ? [`completed: ${created}`] : []),
        'participants:',
        '  - role: authored',
        '    harness: Claude Code',
        '    model: Example 1',
        '    address: node:first#aaaa1111',
        `    at: ${created}`,
        'category: improvement',
        'priority: normal',
        '---',
        '',
        '# Laid by hand',
        '',
        text,
        '',
      ].join('\n'),
    );
    return path.relative(root, file);
  };
  const create = async (text: string | null) => {
    if (text !== null) await writeFile(path.join(root, 'text.md'), text);
    return task(
      FIRST,
      ...['new', 'one-format', ...NAMED, ...DESCRIBED],
      ...(text === null ? [] : ['--text', 'text.md']),
    );
  };
  const docCheck = async (...args: string[]) => {
    const said: string[] = [];
    const io = { cwd: root, stdout: said.push.bind(said), stderr: said.push.bind(said) };
    return { exitCode: await runDocCli(['check', ...args], io), said: said.join('\n') };
  };
  const command = async (...args: string[]) => {
    const { exitCode, stdout, stderr } = await runProcess(
      [process.execPath, CLI, 'quality', ...args],
      root,
      { environmentWith: owner },
    );
    return { exitCode, said: `${stdout}${stderr}` };
  };
  return { ...backlog, lay, create, docCheck, command };
}

const PLAN = '## Plan\n\n- [ ] Write the reader.\n';

test('a new task without the section is refused by name, and leaves no file', async () => {
  const { create, places } = await requiring(REQUIRED);
  const refused = await create(PLAN);
  expect(refused.exitCode).toBe(1);
  expect(refused.said).toContain('missing-required-section');
  expect(refused.said).toContain('`## Origin` is required of tasks');
  expect(refused.said).toContain('(who asked)');
  expect(await places()).toEqual({});
  expect(await create(`## Origin\n\nA letter.\n\n${PLAN}`)).toMatchObject({
    exitCode: 0,
  });
  expect(await places()).toEqual({ inbox: ['one-format.md'] });
});

test('a task written without a text gets every section that is required', async () => {
  const { create, read, checked } = await requiring(REQUIRED, {
    ...REQUIRED,
    section: 'why',
  });
  expect(await create(null)).toMatchObject({ exitCode: 0 });
  expect(
    [...(await read('inbox')).matchAll(/^## (.+)$/gm)].map(([, name]) => name),
  ).toEqual(['Origin', 'Why', 'Plan', 'Acceptance']);
  expect((await checked()).exitCode).toBe(0);
});

test('every check of a live task names the file, the line and the heading it expects', async () => {
  const { lay, docCheck, command, task, places } = await requiring(REQUIRED);
  const file = await lay('inbox', `## Origin (a letter of June)\n\nText.\n\n${PLAN}`);
  const saved = [
    await docCheck(file),
    await command('stamp', file),
    await command('backlog'),
  ];
  for (const { exitCode, said } of [...saved, await task(FIRST, 'take', 'by-hand')]) {
    expect(exitCode).toBe(1);
    expect(said).toContain('«Origin (a letter of June)»');
    expect(said).toContain('write the heading `## Origin` alone');
  }
  /* What is not written yet has no lines to name. */
  for (const { said } of saved) expect(said).toContain(`${path.basename(file)}:19`);
  expect(await places()).toEqual({ inbox: ['by-hand.md'] });
  const { said } = await docCheck(file, '--json');
  expect(JSON.parse(said)).toMatchObject({
    findingsCount: 1,
    sections: [{ file, line: 19, section: 'Origin (a letter of June)' }],
  });
});

test('a heading in an example is no section, and a task in work is not closed without one', async () => {
  const { lay, docCheck, task, places } = await requiring(REQUIRED);
  const file = await lay(
    'in-progress',
    '```md\n## Origin\n```\n\n## Plan\n\n- [x] Do it.\n  Done: `body.md`\n',
  );
  expect((await docCheck(file)).said).toContain('`## Origin` is required');
  const done = await task(FIRST, 'done', 'by-hand');
  expect(done).toMatchObject({
    exitCode: 1,
    said: expect.stringContaining('task-not-finished'),
  });
  expect(await places()).toEqual({ 'in-progress': ['by-hand.md'] });
});

test('closed, frozen and earlier tasks are not asked, nor is a stage the rule does not name', async () => {
  const { lay, docCheck } = await requiring({
    ...REQUIRED,
    since: '2026-05-01',
    stages: ['in-progress'],
  });
  await lay('done', 'Closed.', { name: 'closed' });
  await lay('icebox', 'Frozen.', { name: 'frozen' });
  await lay('inbox', 'An idea.', { name: 'idea' });
  await lay('in-progress', 'Older.', {
    name: 'older',
    created: '2026-04-30 10:00 +00:00',
  });
  expect(await docCheck()).toMatchObject({ exitCode: 0 });
  await lay('in-progress', 'Later.', { name: 'later' });
  const { exitCode, said } = await docCheck();
  expect(exitCode).toBe(1);
  expect(said.match(/is required of tasks/g)).toHaveLength(1);
  expect(said).toContain('2026-06-01-later.md:1');
});

test('a repository that requires no section is checked as before', async () => {
  const { create, docCheck, places } = await requiring();
  expect(await create(PLAN)).toMatchObject({ exitCode: 0 });
  expect(await docCheck()).toMatchObject({ exitCode: 0 });
  expect(await places()).toEqual({ inbox: ['one-format.md'] });
});

test('the declaration needs the words of the headings, and is shown to hold on its own day', async () => {
  const passport = (rules: object) => ({
    schemaVersion: 1,
    identity: { repositoryId: 'example/tasks' },
    rules,
  });
  expect(
    PassportSchema.safeParse(passport({ requiredSections: [REQUIRED] })).error?.issues,
  ).toMatchObject([{ path: ['rules', 'requiredSections'] }]);
  const { root } = await requiring(REQUIRED, {
    ...REQUIRED,
    section: 'result',
    basis: 'updated',
  });
  const { outcomes, loadBearing } = await inspectDeclaredRequirements(root);
  expect(outcomes.map(({ field, failure }) => ({ field, failure }))).toEqual([
    { field: 'section origin', failure: null },
    { field: 'section result', failure: null },
  ]);
  expect(loadBearing).toBe(true);
});
