import { expect, test } from 'bun:test';
import { planTaskOf } from '../src/plan-tasks.ts';
import { inspectTaskRelationGraph } from '../src/task-relation-graph.ts';
import { readTaskRelations } from '../src/task-relations.ts';

const parent = '2026-11-05-parent.md';
const child = '2026-11-05-child.md';
const forms = [
  `related:\n  - ref: ${parent}\n    relation: part-of`,
  `"related": [{ref: ${parent}, relation: part-of}]`,
  `'related': [{ref: ${parent}, relation: part-of}]`,
  `{related: [{ref: ${parent}, relation: part-of}]}`,
  `related: {ref: ${parent}, relation: part-of}`,
];

for (const header of forms) {
  test(`relation and plan readers agree on ${header.split('\n')[0]}`, () => {
    const parsed = readTaskRelations(header);
    expect(parsed.issues).toEqual([]);
    expect(parsed.entries.map(({ ref, relation }) => ({ ref, relation }))).toEqual([
      { ref: parent, relation: 'part-of' },
    ]);
    const entry = parsed.entries[0];
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing-relation');
    expect(header.split('\n')[entry.line - 1]?.slice(entry.column - 1)).toStartWith(
      parent,
    );
    expect(planTaskOf(child, 'planned', `---\n${header}\n---\n`)?.parents).toEqual([
      parent,
    ]);
    const graph = inspectTaskRelationGraph({
      documents: [
        {
          file: child,
          repository: 'owner/repo',
          kind: 'task',
          relations: parsed.entries,
        },
      ],
      completeRepositories: ['owner/repo'],
    });
    expect(graph.issues.map(({ reason }) => reason)).toEqual(['unknown-relation-target']);
  });
}

test('absence is empty; malformed and duplicate relations cannot produce a partial plan', () => {
  for (const header of ['title: No relations', '{title: No relations}']) {
    expect(readTaskRelations(header)).toEqual({ entries: [], issues: [] });
    expect(planTaskOf(child, 'planned', `---\n${header}\n---\n`)?.parents).toEqual([]);
  }
  for (const header of [
    '"related": [',
    '"related": [{ref: nope, relation: part-of}]',
    `"related": [{ref: ${parent}, relation: part-of, extra: true}]`,
    `{related: [{ref: ${parent}, relation: part-of}, {ref: ${parent}, relation: part-of}]}`,
    'related: []\n"related": []',
  ]) {
    expect(readTaskRelations(header).issues.length).toBeGreaterThan(0);
    expect(planTaskOf(child, 'planned', `---\n${header}\n---\n`)).toBeNull();
  }
});

test('quoted keys and flow headers preserve cycle checks', () => {
  const graph = inspectTaskRelationGraph({
    documents: [
      {
        file: child,
        repository: 'owner/repo',
        kind: 'task',
        relations: readTaskRelations(forms[1] ?? '').entries,
      },
      {
        file: parent,
        repository: 'owner/repo',
        kind: 'task',
        relations: readTaskRelations(`{related: [{ref: ${child}, relation: part-of}]}`)
          .entries,
      },
    ],
    completeRepositories: ['owner/repo'],
  });
  expect(graph.issues.map(({ reason }) => reason)).toEqual([
    'part-of-cycle',
    'part-of-cycle',
  ]);
});
