import { expect, test } from 'bun:test';
import path from 'node:path';
import {
  describeBacklogClassification,
  inspectBacklogClassification,
} from '../src/backlog-classification.ts';
import { backlogProject, categoryTask } from './fixtures/backlog-project.ts';

test('the inventory counts old missing fields before the first edit, ranks projects and excludes done', async () => {
  const a = await backlogProject();
  const b = await backlogProject();
  await a.put(
    'docs/backlog/planned/2026-08-01-a.md',
    categoryTask({
      updated: '2026-08-01',
      priority: null,
    }),
  );
  await a.put(
    'docs/backlog/icebox/2026-08-01-b.md',
    categoryTask({
      stage: 'icebox',
      category: 'bug',
      priority: null,
    }),
  );
  await a.put(
    'docs/backlog/done/2026-08-01-c.md',
    categoryTask({
      stage: 'done',
      priority: null,
    }),
  );
  await b.put(
    'docs/backlog/inbox/2026-08-01-d.md',
    categoryTask({
      stage: 'inbox',
      category: 'feature',
    }),
  );
  const report = await inspectBacklogClassification([b.root, a.root, a.root]);
  expect(report.projects.map((project) => project.root)).toEqual([a.root, b.root]);
  expect(report.projects.map((project) => project.counts)).toEqual([
    {
      tasks: 2,
      missingCategory: 1,
      missingPriority: 2,
      missingEither: 2,
      missingBoth: 1,
    },
    {
      tasks: 1,
      missingCategory: 0,
      missingPriority: 0,
      missingEither: 0,
      missingBoth: 0,
    },
  ]);
  expect(describeBacklogClassification(report)).toContain(
    '2 missing category or priority (1 missing both',
  );
});

test('unreadable roots, declarations and headers are unknown, never zero', async () => {
  const p = await backlogProject();
  await p.put('docs/backlog/planned/2026-08-01-a.md', '---\ncategory: [\n---\n');
  let report = await inspectBacklogClassification([p.root, path.join(p.root, 'absent')]);
  expect(report.projects).toHaveLength(2);
  expect(
    report.projects.every(
      (project) => project.status === 'unavailable' && project.counts === null,
    ),
  ).toBe(true);
  expect(report.projects.find((project) => project.root === p.root)?.unreadable).toEqual([
    '2026-08-01-a.md',
  ]);
  expect(describeBacklogClassification(report)).toContain('? ');
  expect(describeBacklogClassification(report)).toContain('2026-08-01-a.md');
  await p.put('.passport.json', '{}');
  report = await inspectBacklogClassification([p.root]);
  expect(report.projects[0]?.counts).toBeNull();
  expect(report.projects[0]?.error).toContain('.passport.json');
});

test('the inventory follows declared root patterns and accepts an explicitly absent backlog', async () => {
  const p = await backlogProject();
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/projects' },
      layout: { backlogRoots: ['projects/*/backlog'] },
    }),
  );
  await p.put(
    'projects/one/backlog/inbox/2026-08-01-a.md',
    categoryTask({ stage: 'inbox', priority: null }),
  );
  await p.put(
    'projects/two/backlog/planned/2026-08-01-b.md',
    categoryTask({ priority: null }),
  );
  expect(
    (await inspectBacklogClassification([p.root])).projects[0]?.counts?.missingBoth,
  ).toBe(2);
  await p.put(
    '.passport.json',
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/projects' },
      layout: { backlogRoots: [] },
    }),
  );
  expect((await inspectBacklogClassification([p.root])).projects[0]?.counts?.tasks).toBe(
    0,
  );
});
