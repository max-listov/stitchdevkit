import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { BacklogStage } from '../src/backlog-reference.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import type { TraceEntry } from '../src/requirements-trace-contract.ts';

const tempRoot = temporaryRoots();
type TaskLink = 'task' | 'alsoTasks';

async function project(link: TaskLink = 'task') {
  const root = await tempRoot('requirements-trace-lifecycle-');
  const put = async (file: string, text: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  const json = (file: string, value: unknown) => put(file, JSON.stringify(value));
  const task = (stage: BacklogStage, file: string, requirements?: string) =>
    put(
      `docs/backlog/${stage}/${file}`,
      `---\ntitle: Requirement claim\nstatus: ${stage}\n${requirements === undefined ? '' : `requirements: ${requirements}\n`}---\n`,
    );
  const entry: TraceEntry = {
    id: 'R-001',
    quote: 'Task claims survive completion',
    section: '1',
    page: 1,
    kind: 'requirement',
    disposition: 'covered',
    spec: 'docs/spec/main.md#requirements',
    task: link === 'task' ? 'closed.md' : 'active.md',
    alsoTasks: link === 'task' ? [] : ['closed.md'],
    check: 'A completed task retains its requirement claim',
    models: [],
    questions: [],
  };
  await Promise.all([
    json('index.json', {
      schemaVersion: 1,
      source: 'requirements.docx',
      sha256: '0'.repeat(64),
      blocks: [{ id: entry.id, text: entry.quote, kind: 'paragraph', section: '1' }],
    }),
    json('pages.json', { pages: { 'R-001': 1 } }),
    json('docs/trace/all.json', [entry]),
    json('trace.json', {
      schema: 'requirements-trace/v1',
      index: 'index.json',
      pages: 'pages.json',
      trace: 'docs/trace',
      specs: ['docs/spec'],
      questions: { files: ['questions.md'], pattern: '\\bQ\\d{2}\\b' },
    }),
    put('docs/spec/main.md', '# Requirements\n'),
    put('questions.md', 'Q01: Is the frozen work required?\n'),
    task('planned', 'closed.md', '[R-001]'),
    ...(link === 'alsoTasks' ? [task('planned', 'active.md', '[R-001]')] : []),
  ]);
  const run = async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSemanticCli(
      ['requirements-trace', '.', '--declaration', 'trace.json'],
      {
        cwd: root,
        packageRoot: root,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      },
    );
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const move = async (stage: BacklogStage) => {
    await mkdir(path.join(root, 'docs/backlog', stage), { recursive: true });
    await rename(
      path.join(root, 'docs/backlog/planned/closed.md'),
      path.join(root, `docs/backlog/${stage}/closed.md`),
    );
    await task(stage, 'closed.md', '[R-001]');
  };
  return { root, json, task, entry, run, move };
}

const clean = { code: 0, out: '1/1 blocks traced, 1 entries', err: '' };

test.each<TaskLink>(['task', 'alsoTasks'])(
  '%s keeps its claim after the real move into done; a missing claim is refused',
  async (link) => {
    const fixture = await project(link);
    expect(await fixture.run()).toEqual(clean);
    await fixture.move('done');
    const file = path.join(fixture.root, 'docs/backlog/done/closed.md');
    const before = await readFile(file, 'utf8');
    expect(await fixture.run()).toEqual(clean);
    expect(await readFile(file, 'utf8')).toBe(before);
    for (const requirements of [undefined, '[]']) {
      await fixture.task('done', 'closed.md', requirements);
      expect(await fixture.run()).toEqual({
        code: 1,
        out: '',
        err: 'R-001 (docs/spec/main.md#requirements): closed.md does not claim the block\n1 findings',
      });
    }
  },
);

test('a done claim missing from the trace is refused until the trace names it', async () => {
  const fixture = await project();
  await fixture.task('done', 'unlisted.md', '[R-001]');
  expect(await fixture.run()).toEqual({
    code: 1,
    out: '',
    err: 'unlisted.md: claims R-001, trace does not name the task\n1 findings',
  });
  await fixture.json('docs/trace/all.json', [
    { ...fixture.entry, alsoTasks: ['unlisted.md'] },
  ]);
  expect(await fixture.run()).toEqual(clean);
});

test('a done task with scalar requirements is refused by field name', async () => {
  const fixture = await project();
  await fixture.move('done');
  await fixture.task('done', 'closed.md', 'R-001');
  const result = await fixture.run();
  expect(result.code).toBe(1);
  expect(result.err).toContain('closed.md: requirements is not a list');
});

test('icebox still covers no requirement and its claims are excluded', async () => {
  const fixture = await project();
  await fixture.move('icebox');
  await fixture.task('icebox', 'closed.md', 'R-999');
  expect(await fixture.run()).toEqual({
    code: 1,
    out: '',
    err: 'R-001 (docs/spec/main.md#requirements): requirement is covered by frozen task closed.md\n1 findings',
  });
  await fixture.task('icebox', 'other.md', '[R-999]');
  await fixture.json('docs/trace/all.json', [
    {
      ...fixture.entry,
      disposition: 'open-question',
      questions: ['Q01'],
      alsoTasks: ['other.md'],
    },
  ]);
  expect(await fixture.run()).toEqual(clean);
});
