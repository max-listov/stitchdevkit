import { expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { BacklogContractInputSchema } from '../src/backlog-contract-schema.ts';
import { PassportCatalogSchema, PassportSchema } from '../src/passport-schema.ts';
import { readPlanTasks } from '../src/plan-tasks.ts';
import { inspectDocumentBody } from '../src/task-body-document.ts';
import {
  backlogProject,
  categoryRequired,
  categoryTask,
} from './fixtures/backlog-project.ts';

const valid = 'docs/backlog/planned/2026-11-04-result.md';
const since = '2026-11-04 18:00 +07:00';

test('hidden files share the checked denominator and a linked task is refused, never followed or skipped', async () => {
  const p = await backlogProject(categoryRequired(since));
  const direct = [
    'docs/backlog/planned/2026-11-04-visible.md',
    'docs/backlog/planned/.2026-11-04-hidden.md',
  ];
  const misplaced = [
    'docs/backlog/runtime/2026-11-04-visible.md',
    'docs/backlog/.runtime/2026-11-04-hidden.md',
  ];
  for (const file of [...direct, ...misplaced]) await p.put(file, categoryTask());
  await mkdir(path.join(p.root, 'docs/backlog/planned/2026-11-04-directory.md'));
  await symlink(
    path.join(p.root, direct[0] ?? ''),
    path.join(p.root, 'docs/backlog/planned/2026-11-04-symlink.md'),
  );
  const r = await inspectBacklogContract({ root: p.root });
  expect(r.tasks.size).toBe(2);
  expect(
    r.findings
      .filter((f) => f.reason === 'missing-required-field')
      .map((f) => f.file)
      .sort(),
  ).toEqual(direct.sort());
  expect(
    r.findings
      .filter((f) => f.reason === 'unknown-stage-folder')
      .map((f) => f.file)
      .sort(),
  ).toEqual([...misplaced, 'docs/backlog/planned/2026-11-04-directory.md'].sort());
  expect(
    r.findings.filter((f) => f.reason === 'not-a-regular-file').map((f) => f.file),
  ).toEqual(['docs/backlog/planned/2026-11-04-symlink.md']);
  const plan = await readPlanTasks(p.root, ['docs/backlog']);
  expect(plan.tasks.map((task) => task.file).sort()).toEqual(
    direct.map((file) => path.basename(file)).sort(),
  );
  expect(plan.unreadable).toEqual(['2026-11-04-symlink.md']);
});

test('each misplaced task is named by file, including nested stages and a root orphan', async () => {
  const p = await backlogProject();
  await p.put(valid, categoryTask());
  const files = [
    'docs/backlog/runtime/2026-11-04-live.md',
    'docs/backlog/runtime/nested/2026-11-04-other.md',
    'docs/backlog/planned/nested/2026-11-04-hidden.md',
    'docs/backlog/2026-11-04-orphan.md',
  ];
  for (const file of files) await p.put(file, categoryTask({ stage: 'done' }));
  const r = await inspectBacklogContract({ root: p.root });
  expect(
    r.findings
      .filter((f) => f.reason === 'unknown-stage-folder')
      .map((f) => f.file)
      .sort(),
  ).toEqual(files.sort());
  expect(r.unknownStageFolders).toBe(4);
  expect(r.tasks.size).toBe(1);
});

test('outbox subtrees under documentation roots and README files are not tasks, retired backlog/outbox is refused, and a folder without a task is a named leftover', async () => {
  const p = await backlogProject(categoryRequired(since));
  await p.put(valid, categoryTask({ category: 'ops' }));
  for (const file of [
    'docs/backlog/README.md',
    'docs/backlog/planned/README.md',
    'docs/backlog/runtime/README.md',
    'docs/outbox/consumer/parcel.md',
  ])
    await p.put(
      file,
      '---\ntitle: Documentation\nstatus: active\n---\n\n- [ ] Not a local task.\n',
    );
  await p.put('docs/backlog/empty/.keep', '');
  await mkdir(path.join(p.root, 'docs/backlog/planned/forgotten'));
  const r = await inspectBacklogContract({ root: p.root });
  expect(r.findings.map((f) => [f.reason, f.file]).sort()).toEqual([
    ['unknown-stage-folder', 'docs/backlog/empty'],
    ['unknown-stage-folder', 'docs/backlog/planned/forgotten'],
    ['unknown-stage-folder', 'docs/backlog/runtime'],
  ]);
  expect(r.tasks.size).toBe(1);
  expect(r.unknownStageFolders).toBe(3);
  expect(
    (await readPlanTasks(p.root, ['docs/backlog'])).tasks.map((t) => t.file),
  ).toEqual(['2026-11-04-result.md']);

  await p.put(
    'docs/backlog/outbox/consumer/parcel.md',
    '---\ntitle: Legacy outbox\n---\n',
  );
  const retired = await inspectBacklogContract({ root: p.root });
  expect(
    retired.findings
      .filter((f) => f.reason === 'outbox-canonical-path')
      .map((f) => f.file),
  ).toEqual(['docs/backlog/outbox/consumer/parcel.md']);
});

test('a parcel may be a document reference, but cannot be a part-of task target', async () => {
  const p = await backlogProject();
  const parcel = 'docs/outbox/consumer/parcel.md';
  await p.put(parcel, '---\ntitle: A parcel\nstatus: inbox\n---\n');
  await p.put(
    valid,
    categoryTask({
      updated: '2026-11-03 23:59 +07:00',
      extra: `related:\n  - ${parcel}`,
    }),
  );
  expect((await inspectBacklogContract({ root: p.root })).findings).toEqual([]);
  await p.put(
    valid,
    categoryTask({ extra: `related:\n  - ref: ${parcel}\n    relation: part-of` }),
  );
  const r = await inspectBacklogContract({ root: p.root });
  expect(
    r.findings.some((f) => f.reason.includes('part-of') && f.hint.includes('task')),
  ).toBe(true);
  expect(r.relationDocuments.find((d) => d.file === parcel)?.kind).toBe('document');
});

test('an outbox task draft may declare part-of an existing task while staying outside task counts', async () => {
  const p = await backlogProject();
  const parcel = 'docs/outbox/consumer/parcel.md';
  await p.put(valid, categoryTask({ category: 'ops' }));
  await p.put(
    parcel,
    '---\ntitle: A parcel\nrelated:\n  - ref: example/project:2026-11-04-result.md\n    relation: part-of\n---\n',
  );
  const r = await inspectBacklogContract({ root: p.root });
  expect(r.findings).toEqual([]);
  expect(r.tasks.size).toBe(1);
  const entry = r.relationDocuments.find((d) => d.file === parcel);
  expect(entry?.kind).toBe('document');
  expect(entry?.outboxDraft).toBe(true);
  expect(r.taskRelations.edges.map((edge) => [edge.source, edge.target])).toEqual([
    [`example/project:${parcel}`, `example/project:${valid}`],
  ]);

  await p.put(
    'docs/outbox/consumer/README.md',
    '---\ntitle: Outbox readme\nrelated:\n  - ref: example/project:2026-11-04-result.md\n    relation: part-of\n---\n',
  );
  const withReadme = await inspectBacklogContract({ root: p.root });
  expect(withReadme.findings.map((f) => [f.file, f.reason])).toEqual([
    ['docs/outbox/consumer/README.md', 'part-of-requires-task'],
  ]);
});

test('a removed lane declaration is refused by its owner, API and CLI, and passed over by a catalog', async () => {
  const declaration = {
    schemaVersion: 1,
    identity: { repositoryId: 'example/project' },
    rules: {
      backlogLanes: {
        values: [{ name: 'runtime', kind: 'lane' }],
        reason: 'A formerly declared operation',
      },
    },
  };
  expect(PassportSchema.safeParse(declaration).success).toBe(false);
  // A repository still on an earlier release declares lanes legitimately; its catalog entry stays.
  const catalogued = PassportCatalogSchema.safeParse(declaration);
  expect(catalogued.success).toBe(true);
  expect(catalogued.data?.identity.repositoryId).toBe('example/project');
  expect(
    BacklogContractInputSchema.safeParse({ root: '.', backlogLanes: [] }).success,
  ).toBe(false);
  const p = await backlogProject();
  await p.put(valid, categoryTask());
  await p.put('.passport.json', JSON.stringify(declaration));
  const result = await p.run();
  expect(result.code).toBe(2);
  expect(result.err).toContain('backlogLanes');
  expect(
    PassportCatalogSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      rules: { futureRule: true },
    }).success,
  ).toBe(true);
});

test('actual --write repairs a canonical neighbour and preserves all bytes of a misplaced task', async () => {
  const p = await backlogProject(categoryRequired(since));
  await p.put(valid, categoryTask({ category: 'fix' }));
  const misplaced = 'docs/backlog/runtime/2026-11-04-closed.md';
  const text = `${categoryTask({ category: 'fix', stage: 'done' }).replace(
    'title: A task result',
    'title: "A task result"',
  )}\nSee docs/backlog/planned/2026-11-04-result.md.\n`;
  await p.put(misplaced, text);
  const r = await p.run([
    '--write',
    '--write-stages',
    'inbox,planned,in-progress,icebox,done',
  ]);
  expect(r.code).toBe(1);
  expect(r.out).toContain('unknown-stage-folder');
  expect(r.out).toContain('unknown folder must be moved');
  expect(await p.read(misplaced)).toBe(text);
  expect(await p.read(valid)).toContain('category: bug');
  expect(
    (
      await inspectDocumentBody({ file: path.join(p.root, misplaced), closing: true })
    ).map((f) => f.reason),
  ).toEqual(['unknown-stage-folder']);
  const stamp = await p.invoke(['stamp', '--completed', misplaced]);
  expect(stamp.code).toBe(1);
  expect(stamp.err).toContain('unknown-stage-folder');
  expect(stamp.out).toContain('updated, completed =');
});

test('stage policy covers an expanded backlog outside the documentation roots', async () => {
  const p = await backlogProject();
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project' },
      layout: { backlogRoots: ['data/projects/*/docs/backlog'] },
    }),
  );
  await p.put(
    'data/projects/alpha/docs/backlog/planned/2026-11-04-valid.md',
    categoryTask(),
  );
  await p.put(
    'data/projects/alpha/docs/backlog/runtime/2026-11-04-live.md',
    categoryTask(),
  );
  const r = await inspectBacklogContract({ root: p.root });
  expect(
    r.findings.filter((f) => f.reason === 'unknown-stage-folder').map((f) => f.file),
  ).toEqual(['data/projects/alpha/docs/backlog/runtime/2026-11-04-live.md']);
  expect(r.tasks.size).toBe(1);
});
