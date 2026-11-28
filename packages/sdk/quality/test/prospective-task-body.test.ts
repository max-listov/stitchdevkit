import { expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { inspectDocumentBody } from '../src/task-body-document.ts';
import { backlogProject } from './fixtures/backlog-project.ts';

const SINCE = '2026-09-23 12:00 +07:00';
const EARLIER = '2026-09-23 11:59 +07:00';
const WRONG_SECTION = '## What is needed\n\n- [ ] A misplaced box.\n';
const ACCEPTANCE = WRONG_SECTION.replace('What is needed', 'Acceptance');

function task(
  body: string,
  options: { stage?: string; created?: string; at?: string } = {},
): string {
  const { stage = 'inbox', created = SINCE, at = created } = options;
  return [
    '---',
    'title: A prospective task',
    'description: Demonstrate the body policy.',
    `status: ${stage}`,
    `created: ${created}`,
    `updated: ${at}`,
    ...(stage === 'done' ? [`completed: ${at}`] : []),
    'participants:',
    '  - role: authored',
    '    harness: Fixture',
    '    model: Fixture',
    `    at: ${at}`,
    'category: bug',
    'priority: normal',
    '---',
    '',
    body,
  ].join('\n');
}

async function compareWithGate(
  project: Awaited<ReturnType<typeof backlogProject>>,
  file: string,
  markdown: string,
) {
  const { root } = project;
  const absolute = path.join(root, file);
  expect(await lstatOrNull(absolute)).toBeNull();
  const findings = await inspectDocumentBody({ root, file, markdown });
  expect(await inspectDocumentBody({ root, file: absolute, markdown })).toEqual(findings);
  expect(await lstatOrNull(absolute)).toBeNull();
  await project.put(file, markdown);
  const report = await inspectBacklogContract({ root });
  expect(report.rawFindings.filter((finding) => finding.file === file)).toEqual(findings);
  return findings;
}

test('the receiver can refuse the same body finding before the future document exists', async () => {
  const project = await backlogProject({ taskBodySince: SINCE });
  expect(
    await compareWithGate(
      project,
      'docs/backlog/inbox/2026-09-23-bad.md',
      task(WRONG_SECTION),
    ),
  ).toMatchObject([{ line: 18, reason: 'checkbox-outside-plan-and-acceptance' }]);
  expect(
    await compareWithGate(
      project,
      'docs/backlog/inbox/2026-09-23-accepted.md',
      task(ACCEPTANCE),
    ),
  ).toEqual([]);
});

test('a journal entry at the threshold brings an old task under the current policy', async () => {
  const project = await backlogProject({ taskBodySince: SINCE });
  expect(
    await compareWithGate(
      project,
      'docs/backlog/inbox/2026-09-23-old.md',
      task(WRONG_SECTION, { created: EARLIER }),
    ),
  ).toEqual([]);
  expect(
    await compareWithGate(
      project,
      'docs/backlog/inbox/2026-09-23-worked.md',
      task(WRONG_SECTION, { created: EARLIER, at: '2026-09-23 13:00 +08:00' }),
    ),
  ).toMatchObject([{ line: 18, reason: 'checkbox-outside-plan-and-acceptance' }]);
});

test('the stage comes from the future path and a checkout may have no body threshold', async () => {
  const archive = await backlogProject({ taskBodySince: SINCE });
  expect(
    await compareWithGate(
      archive,
      'docs/backlog/done/2026-09-23-open.md',
      task(ACCEPTANCE, { stage: 'done' }),
    ),
  ).toMatchObject([{ line: 19, reason: 'open-box-in-closed-record' }]);

  const withoutPolicy = await backlogProject();
  expect(
    await compareWithGate(
      withoutPolicy,
      'docs/backlog/inbox/2026-09-23-old-form.md',
      task(WRONG_SECTION),
    ),
  ).toEqual([]);
  expect(
    await compareWithGate(
      withoutPolicy,
      'docs/backlog/working/2026-09-23-misplaced.md',
      task(WRONG_SECTION),
    ),
  ).toMatchObject([{ line: 1, reason: 'unknown-stage-folder' }]);
});

test('a future stage qualifies its wildcard backlog root without creating directories', async () => {
  const project = await backlogProject();
  await project.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      layout: { backlogRoots: ['data/projects/*/docs/backlog'] },
      rules: { taskBodySince: SINCE, vocabulary: 'ru' },
    }),
  );
  const file = 'data/projects/first/docs/backlog/inbox/2026-09-23-task.md';
  const markdown = task(WRONG_SECTION);
  const expected = [{ line: 18, reason: 'checkbox-outside-plan-and-acceptance' }];
  expect(await inspectDocumentBody({ root: project.root, file, markdown })).toMatchObject(
    expected,
  );
  expect(await lstatOrNull(path.join(project.root, 'data'))).toBeNull();
  expect(await compareWithGate(project, file, markdown)).toMatchObject(expected);
});

test('the explicitly selected checkout supplies its policy even below another passport', async () => {
  const project = await backlogProject({ taskBodySince: SINCE });
  await project.put(
    'docs/.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/another' },
    }),
  );
  const file = 'docs/backlog/inbox/2026-09-23-task.md';
  expect(await compareWithGate(project, file, task(WRONG_SECTION))).toMatchObject([
    { line: 18, reason: 'checkbox-outside-plan-and-acceptance' },
  ]);
  expect(await inspectDocumentBody({ file: path.join(project.root, file) })).toEqual([]);
});

test('a prospective document cannot use an external or symbolic path', async () => {
  const { root } = await backlogProject({ taskBodySince: SINCE });
  const elsewhere = await backlogProject();
  const target = path.join(elsewhere.root, 'future.md');
  const markdown = task(ACCEPTANCE);
  await expect(inspectDocumentBody({ root, file: target, markdown })).rejects.toThrow(
    'task-body-file-outside-checkout',
  );
  await mkdir(path.join(root, 'docs/backlog'), { recursive: true });
  await symlink(elsewhere.root, path.join(root, 'docs/backlog/inbox'));
  await expect(
    inspectDocumentBody({ root, file: 'docs/backlog/inbox/future.md', markdown }),
  ).rejects.toThrow('task-body-file-path-invalid');
  const parentShortcut = 'docs/backlog/inbox/../future.md';
  for (const file of [
    '../future.md',
    parentShortcut,
    `${root}${path.sep}${parentShortcut}`,
  ]) {
    await expect(inspectDocumentBody({ root, file, markdown })).rejects.toThrow(
      'has a parent directory component',
    );
  }
  await symlink(target, path.join(root, 'docs/backlog/future.md'));
  await expect(
    inspectDocumentBody({ root, file: 'docs/backlog/future.md', markdown }),
  ).rejects.toThrow('task-body-file-path-invalid');
  expect(await lstatOrNull(target)).toBeNull();
});
