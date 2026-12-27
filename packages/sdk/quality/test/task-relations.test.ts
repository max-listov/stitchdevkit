import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import {
  inspectTaskRelationGraph,
  type RelationDocument,
  RelationDocumentSchema,
  TaskRelationGraphSchema,
} from '../src/task-relation-graph.ts';
import { readTaskRelations, TaskRelationsResultSchema } from '../src/task-relations.ts';
import { TASK_RELATIONS_CONFORMANCE } from './fixtures/task-relations-conformance.ts';

for (const example of TASK_RELATIONS_CONFORMANCE) {
  test(example.about, () => {
    const result = TaskRelationsResultSchema.parse(
      readTaskRelations(example.frontmatter),
    );
    expect(
      result.entries.map(({ line: _line, column: _column, ...entry }) => entry),
    ).toEqual([...example.entries]);
    expect(result.issues.map((issue) => issue.reason)).toEqual([...example.reasons]);
  });
}

function document(
  file: string,
  related = '',
  kind: 'task' | 'document' = 'task',
  repository = 'owner/repo',
): RelationDocument {
  return { file, repository, kind, relations: readTaskRelations(related).entries };
}
const a = '2026-09-01-a.md';
const b = '2026-09-01-b.md';
const c = '2026-09-01-c.md';
const part = (ref: string) => `related: [{ref: ${ref}, relation: part-of}]`;
const inspect = (documents: RelationDocument[], completeRepositories = ['owner/repo']) =>
  TaskRelationGraphSchema.parse(
    inspectTaskRelationGraph({ documents, completeRepositories }),
  );

test('M:N membership is directed, and context never adds membership', () => {
  const result = inspect([
    document(
      a,
      `related: [{ref: ${b}, relation: part-of}, {ref: ${c}, relation: part-of}]`,
    ),
    document(b, `related: ${c}`),
    document(c),
  ]);
  expect(result.issues).toEqual([]);
  expect(
    result.edges
      .filter((edge) => edge.relation === 'part-of')
      .map((edge) => [edge.source, edge.target]),
  ).toEqual([
    [`owner/repo:${a}`, `owner/repo:${b}`],
    [`owner/repo:${a}`, `owner/repo:${c}`],
  ]);
  expect(
    result.edges.filter(
      (edge) => edge.source === `owner/repo:${b}` && edge.relation === 'part-of',
    ),
  ).toEqual([]);
});
test('ordinary related resolves documents; part-of requires task on both sides', () => {
  const target = 'docs/research/context.md';
  expect(
    inspect([document(a, `related: ${target}`), document(target, '', 'document')]).issues,
  ).toEqual([]);
  expect(
    inspect([document(a, part(target)), document(target, '', 'document')]).issues[0]
      ?.reason,
  ).toBe('part-of-requires-task');
  expect(
    inspect([document(target, part(a), 'document'), document(a)]).issues[0]?.reason,
  ).toBe('part-of-requires-task');
});
test('self-reference and cycles are explicit, including cross-repository cycles', () => {
  expect(inspect([document(a, part(a))]).issues[0]?.reason).toBe('self-task-relation');
  const cycle = inspect(
    [
      document(a, part(`other/repo:${b}`)),
      document(b, part(`owner/repo:${a}`), 'task', 'other/repo'),
    ],
    ['owner/repo', 'other/repo'],
  );
  expect(cycle.issues.map((issue) => issue.reason)).toEqual([
    'part-of-cycle',
    'part-of-cycle',
  ]);
  expect(
    inspect([document(a, `related: ${b}`), document(b, `related: ${a}`)]).issues,
  ).toEqual([]);
});
test('missing, ambiguous, and incomplete are different results', () => {
  expect(inspect([document(a, part(b))]).issues[0]?.reason).toBe(
    'unknown-relation-target',
  );
  expect(
    inspect([document(a, part(b)), document(`inbox/${b}`), document(`done/${b}`)])
      .issues[0]?.reason,
  ).toBe('ambiguous-relation-target');
  const unresolved = inspect([document(a, part(`other/repo:${b}`))]);
  expect(unresolved.issues).toEqual([]);
  expect(unresolved.unresolved).toEqual([
    { source: `owner/repo:${a}`, ref: `other/repo:${b}`, relation: 'part-of' },
  ]);
  expect(
    inspect([document(a, part(`other/repo:${b}`))], ['owner/repo', 'other/repo'])
      .issues[0]?.reason,
  ).toBe('unknown-relation-target');
});
test('duplicates after reference resolution cannot count twice', () => {
  const result = inspect([
    document(
      a,
      `related: [{ref: ${b}, relation: part-of}, {ref: owner/repo:${b}, relation: part-of}]`,
    ),
    document(b),
  ]);
  expect(result.issues[0]?.reason).toBe('duplicate-task-relation');
  expect(result.edges).toHaveLength(1);
});

test('declared kind disambiguates a task and a document sharing their basename', () => {
  const taskPath = `docs/backlog/done/${b}`;
  const researchPath = `docs/research/${b}`;
  const targets = [document(taskPath), document(researchPath, '', 'document')];
  expect(inspect([document(a, `related: ${b}`), ...targets]).issues[0]?.reason).toBe(
    'ambiguous-relation-target',
  );
  for (const [kind, file] of [
    ['task', taskPath],
    ['document', researchPath],
  ]) {
    const result = inspect([
      document(a, `related: [{ref: ${b}, relation: related, kind: ${kind}}]`),
      ...targets,
    ]);
    expect(result.issues).toEqual([]);
    expect(result.edges.map((edge) => edge.target)).toEqual([`owner/repo:${file}`]);
  }
  expect(
    inspect([document(a, `related: ${researchPath}`), ...targets]).edges[0]?.target,
  ).toBe(`owner/repo:${researchPath}`);
  const moved = inspect([
    document(a, `related: [{ref: ${b}, relation: part-of, kind: task}]`),
    document(`docs/backlog/planned/${b}`),
    document(researchPath, '', 'document'),
  ]);
  expect(moved.issues).toEqual([]);
  expect(moved.edges[0]?.target).toBe(`owner/repo:docs/backlog/planned/${b}`);
});

test('same-kind duplicates stay ambiguous and kind never overrides the actual target', () => {
  const related = `related: [{ref: ${b}, relation: related, kind: task}]`;
  expect(
    inspect([document(a, related), document(`first/${b}`), document(`second/${b}`)])
      .issues[0]?.reason,
  ).toBe('ambiguous-relation-target');
  expect(
    inspect([document(a, related), document(`docs/research/${b}`, '', 'document')])
      .issues[0]?.reason,
  ).toBe('unknown-relation-target');
  expect(
    inspect([
      document(a, `related: [{ref: docs/research/${b}, relation: related, kind: task}]`),
      document(`docs/research/${b}`, '', 'document'),
    ]).issues[0]?.reason,
  ).toBe('unknown-relation-target');
  expect(
    inspect([
      document(a, `related: [{ref: ${b}, relation: part-of, kind: document}]`),
      document(b, '', 'document'),
    ]).issues[0]?.reason,
  ).toBe('part-of-requires-task');
});

test('foreign typed targets preserve unresolved kind and resolve only complete catalogs', () => {
  const related = `related: [{ref: other/repo:${b}, relation: part-of, kind: task}]`;
  const source = document(a, related);
  expect(inspect([source]).unresolved).toEqual([
    {
      source: `owner/repo:${a}`,
      ref: `other/repo:${b}`,
      relation: 'part-of',
      kind: 'task',
    },
  ]);
  const complete = ['owner/repo', 'other/repo'];
  const result = inspect(
    [
      source,
      document(`docs/backlog/inbox/${b}`, '', 'task', 'other/repo'),
      document(`docs/research/${b}`, '', 'document', 'other/repo'),
    ],
    complete,
  );
  expect(result.issues).toEqual([]);
  expect(result.edges[0]?.target).toBe(`other/repo:docs/backlog/inbox/${b}`);
  expect(inspect([source], complete).issues[0]?.reason).toBe('unknown-relation-target');
});

test('kind-distinct references coexist, while repeated resolved targets cannot count twice', () => {
  const refs = `related: [{ref: ${b}, relation: related, kind: task}, {ref: ${b}, relation: related, kind: document}]`;
  expect(readTaskRelations(refs).issues).toEqual([]);
  const result = inspect([
    document(a, refs),
    document(`docs/backlog/inbox/${b}`),
    document(`docs/research/${b}`, '', 'document'),
  ]);
  expect(result.issues).toEqual([]);
  expect(result.edges).toHaveLength(2);
  const duplicate = inspect([
    document(
      a,
      `related: [{ref: ${b}, relation: related}, {ref: ${b}, relation: related, kind: task}]`,
    ),
    document(b),
  ]);
  expect(duplicate.issues[0]?.reason).toBe('duplicate-task-relation');
  expect(duplicate.edges).toHaveLength(1);
  expect(
    readTaskRelations(
      `related: [{ref: ${b}, relation: related, kind: task}, {ref: ${b}, relation: related, kind: task}]`,
    ).issues[0]?.reason,
  ).toBe('duplicate-task-relation');
});
test('positions survive quoted ref values and YAML comments', () => {
  const result = readTaskRelations(
    'title: Test\nrelated:\n  - ref: "2026-09-01-a.md" # parent\n    relation: part-of',
  );
  expect(result.entries).toEqual([{ ref: a, relation: 'part-of', line: 3, column: 10 }]);
  expect(readTaskRelations('related: [').issues[0]?.reason).toBe(
    'relations-invalid-yaml',
  );
  expect(readTaskRelations('related: []\nrelated: []').issues[0]?.reason).toBe(
    'relations-invalid-yaml',
  );
  expect(
    readTaskRelations('related: [{ref: test, relation: part-of, extra: true}]').issues[0]
      ?.reason,
  ).toBe('invalid-task-relation');
});

const tempRoot = temporaryRoots();
test('the complete backlog reader preserves kind when task and research basenames collide', async () => {
  const root = await tempRoot('task-relation-kind-');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(root, 'docs/research'), { recursive: true });
  for (const file of [`docs/backlog/inbox/${b}`, `docs/research/${b}`])
    await writeFile(
      path.join(root, file),
      file.includes('/backlog/')
        ? '---\ntitle: Target\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\n---\n'
        : '---\ntitle: Context\n---\n',
    );
  const source = path.join(root, 'docs/backlog/inbox', a);
  await writeFile(
    source,
    `---\ntitle: Followup\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - ref: ${b}\n    relation: part-of\n    kind: task\n  - docs/research/${b}\n---\n`,
  );
  const report = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(report.findings).toEqual([]);
  expect(report.taskRelations.issues).toEqual([]);
  expect(report.taskRelations.edges.map((edge) => edge.target)).toEqual([
    `owner/repo:docs/backlog/inbox/${b}`,
    `owner/repo:docs/research/${b}`,
  ]);
  expect(
    report.relationDocuments.find((entry) => entry.file.endsWith(a))?.relations[0]?.kind,
  ).toBe('task');
  await writeFile(
    source,
    `---\ntitle: Followup\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated: ${b}\n---\n`,
  );
  const ambiguous = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(ambiguous.findings.map((finding) => finding.reason)).toEqual([
    'ambiguous-relation-target',
  ]);
  expect(ambiguous.findings[0]?.hint).toContain(
    `{ ref: ${b}, relation: related, kind: task }`,
  );
});

test('stage-in-reference --write disambiguates with kind: task instead of looping into ambiguous-relation-target', async () => {
  const root = await tempRoot('task-relation-write-loop-');
  await mkdir(path.join(root, 'docs/backlog/in-progress'), { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(root, 'docs/research'), { recursive: true });
  await writeFile(
    path.join(root, 'docs/backlog/in-progress', b),
    '---\ntitle: Target\ndescription: It is broken\nstatus: in-progress\ncreated: 2026-08-01\nupdated: 2026-10-01\n---\n',
  );
  await writeFile(path.join(root, 'docs/research', b), '---\ntitle: Research\n---\n');
  const source = path.join(root, 'docs/backlog/inbox', a);
  await writeFile(
    source,
    `---\ntitle: Followup\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - docs/backlog/in-progress/${b}\n---\n`,
  );

  const initial = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  const repaired = await repairBacklogContract({ root, report: initial });
  expect(repaired.written).toEqual([`docs/backlog/inbox/${a}`]);
  expect(await Bun.file(source).text()).toContain(
    `  - { ref: ${b}, relation: related, kind: task }`,
  );

  const after = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(after.findings).toEqual([]);
  expect(after.taskRelations.issues).toEqual([]);
  expect(after.taskRelations.edges.map((edge) => edge.target)).toEqual([
    `owner/repo:docs/backlog/in-progress/${b}`,
  ]);

  /* A second --write is a clean no-op and never breaks the disambiguated entry. */
  const second = await repairBacklogContract({ root, report: after });
  expect(second.written).toEqual([]);
});

test('stage-in-reference --write covers non-colliding negative control, multi-entry flow, mappings, self-keyed refs, malformed names and refuses unsafe quoted comma-scalars', async () => {
  const c = '2026-09-03-c.md';
  const root = await tempRoot('task-relation-write-matrix-');
  await mkdir(path.join(root, 'docs/backlog/in-progress'), { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(root, 'docs/research'), { recursive: true });
  await writeFile(
    path.join(root, 'docs/backlog/in-progress', b),
    '---\ntitle: Target B\ndescription: It is broken\nstatus: in-progress\ncreated: 2026-08-01\nupdated: 2026-10-01\n---\n',
  );
  await writeFile(
    path.join(root, 'docs/backlog/in-progress', c),
    '---\ntitle: Target C\ndescription: It is broken\nstatus: in-progress\ncreated: 2026-08-01\nupdated: 2026-10-01\n---\n',
  );
  await writeFile(path.join(root, 'docs/research', b), '---\ntitle: Research B\n---\n');

  const source = path.join(root, 'docs/backlog/inbox', a);

  /* 1) Negative control: non-colliding task repairs to bare filename, never typed object. */
  await writeFile(
    source,
    `---\ntitle: Plain\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - docs/backlog/in-progress/${c}\n---\n`,
  );
  await repairBacklogContract({
    root,
    report: await inspectBacklogContract({ root, repositoryKey: 'owner/repo' }),
  });
  expect(await Bun.file(source).text()).toContain(`  - ${c}\n`);
  expect(await Bun.file(source).text()).not.toContain('kind: task');

  /* 2) Multi-entry flow sequence [non-colliding, colliding] settles in one pass. */
  await writeFile(
    source,
    `---\ntitle: Flow\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated: [docs/backlog/in-progress/${c}, docs/backlog/in-progress/${b}]\n---\n`,
  );
  await repairBacklogContract({
    root,
    report: await inspectBacklogContract({ root, repositoryKey: 'owner/repo' }),
  });
  expect(await Bun.file(source).text()).toContain(
    `related: [${c}, { ref: ${b}, relation: related, kind: task }]`,
  );
  expect(
    (await inspectBacklogContract({ root, repositoryKey: 'owner/repo' })).findings,
  ).toEqual([]);

  /* 3) Block mapping with part-of + self-keyed stage path both settle in one pass. */
  await writeFile(
    source,
    `---\ntitle: Mapping\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - ref: docs/backlog/in-progress/${b}\n    relation: part-of\n  - owner/repo:docs/backlog/in-progress/${b}\n---\n`,
  );
  await repairBacklogContract({
    root,
    report: await inspectBacklogContract({ root, repositoryKey: 'owner/repo' }),
  });
  const mappingReport = await inspectBacklogContract({
    root,
    repositoryKey: 'owner/repo',
  });
  expect(mappingReport.findings).toEqual([]);
  expect(mappingReport.taskRelations.issues).toEqual([]);

  /* 4) Flow mapping { ref, relation: part-of } adds kind: task and settles in one pass. */
  await writeFile(
    source,
    `---\ntitle: FlowMap\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - { ref: docs/backlog/in-progress/${b}, relation: part-of }\n---\n`,
  );
  await repairBacklogContract({
    root,
    report: await inspectBacklogContract({ root, repositoryKey: 'owner/repo' }),
  });
  expect(
    (await inspectBacklogContract({ root, repositoryKey: 'owner/repo' })).findings,
  ).toEqual([]);

  /* 5) Unsafe quoted comma-scalar inside flow sequence is refused without corrupting YAML. */
  const unsafe = `---\ntitle: Quoted\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated: ["foo, docs/backlog/in-progress/${b}, bar"]\n---\n`;
  await writeFile(source, unsafe);
  const unsafeReport = await inspectBacklogContract({
    root,
    repositoryKey: 'owner/repo',
  });
  expect(unsafeReport.findings.some((finding) => !finding.repairable)).toBe(true);
  await repairBacklogContract({ root, report: unsafeReport });
  expect(await Bun.file(source).text()).toBe(unsafe);

  /* 6) Missing .md (malformed-task-name) does not guess kind: task or print a stage hint. */
  const stem = b.slice(0, -3);
  await writeFile(
    source,
    `---\ntitle: Stem\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated: ${stem}\n---\n`,
  );
  const stemReport = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  const stemFinding = stemReport.findings.find(
    (finding) => finding.reason === 'malformed-task-name',
  );
  expect(stemFinding?.hint).not.toContain('stage');
  await repairBacklogContract({ root, report: stemReport });
  expect(await Bun.file(source).text()).toContain(`related: ${b}\n`);
  expect(await Bun.file(source).text()).not.toContain('kind: task');

  /* 7) Ambiguous part-of hint never suggests using the non-task document path. */
  await writeFile(
    source,
    `---\ntitle: PartOfAmbiguous\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - ref: ${b}\n    relation: part-of\n---\n`,
  );
  const partOfReport = await inspectBacklogContract({
    root,
    repositoryKey: 'owner/repo',
  });
  const partOfFinding = partOfReport.findings.find(
    (finding) => finding.reason === 'ambiguous-relation-target',
  );
  expect(partOfFinding?.hint).toContain(`{ ref: ${b}, relation: part-of, kind: task }`);
  expect(partOfFinding?.hint).not.toContain('document path');
});

test('a related file outside the corpus resolves while it exists in the repository', async () => {
  const root = await tempRoot('task-relations-');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await writeFile(path.join(root, 'docs/index.json'), '{}\n');
  const write = (related: string) =>
    writeFile(
      path.join(root, 'docs/backlog/inbox', a),
      `---\ntitle: Test\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\nrelated:\n  - ${related}\n---\n`,
    );
  await write('docs/index.json');
  const report = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(report.taskRelations.issues).toEqual([]);
  expect(report.taskRelations.edges.map((edge) => edge.target)).toEqual([
    'owner/repo:docs/index.json',
  ]);
  await write('docs/gone.json');
  const gone = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(gone.taskRelations.issues[0]?.reason).toBe('unknown-relation-target');
  const outside = await tempRoot('task-relations-outside-');
  await writeFile(path.join(outside, 'secret.json'), '{}\n');
  await symlink(path.join(outside, 'secret.json'), path.join(root, 'docs/link.json'));
  for (const refused of [
    'docs/backlog',
    'docs/index.json/',
    './docs/index.json',
    'docs/x/../index.json',
    'docs/link.json',
  ]) {
    await write(refused);
    const report = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
    expect(report.taskRelations.edges).toEqual([]);
  }
  await write('owner/repo:docs/index.json');
  const keyed = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(keyed.taskRelations.issues).toEqual([]);
});

test('public backlog reader carries typed metadata and validates the complete corpus', async () => {
  const root = await tempRoot('task-relations-');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  for (const [name, related] of [
    [a, part(b)],
    [b, ''],
  ]) {
    await writeFile(
      path.join(root, 'docs/backlog/inbox', name ?? ''),
      `---\ntitle: Test\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\n${related}\n---\n`,
    );
  }
  const report = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(report.findings).toEqual([]);
  expect(
    report.relationDocuments.find((doc) => doc.file.endsWith(a))?.relations[0]?.relation,
  ).toBe('part-of');
  expect(report.taskRelations.edges[0]?.relation).toBe('part-of');
  await writeFile(
    path.join(root, 'docs/backlog/inbox', a),
    `---\ntitle: Test\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\n${part(`other/repo:${b}`)}\n---\n`,
  );
  const partial = await inspectBacklogContract({ root, repositoryKey: 'owner/repo' });
  expect(partial.taskRelations.unresolved).toHaveLength(1);
  expect(partial.externalRelations).toBe(1);
  expect(partial.outsideFindings).toBe(0);
  expect(describeBacklogContract(partial)).toContain('1 unresolved');
  await writeFile(
    path.join(root, 'docs/backlog/inbox', a),
    `---\ntitle: Test\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\n${part(b)}\n---\n`,
  );
  await writeFile(
    path.join(root, 'docs/backlog/inbox', b),
    `---\ntitle: Test\ndescription: It is broken\nstatus: inbox\ncreated: 2026-08-01\nupdated: 2026-10-01\n${part(a)}\n---\n`,
  );
  expect(
    (await inspectBacklogContract({ root, repositoryKey: 'owner/repo' })).findings.map(
      (issue) => issue.reason,
    ),
  ).toEqual(['part-of-cycle', 'part-of-cycle']);
});

test('outbox task draft schema rejects task+outboxDraft and graph allows only outgoing part-of to a task', () => {
  expect(
    RelationDocumentSchema.safeParse({
      repository: 'example/repo',
      file: `docs/backlog/planned/${a}`,
      kind: 'task',
      outboxDraft: true,
      relations: [],
    }).success,
  ).toBe(false);
  const draft = (file: string, related = ''): RelationDocument => ({
    repository: 'example/repo',
    file,
    kind: 'document',
    outboxDraft: true,
    relations: readTaskRelations(related).entries,
  });
  const src = 'data/docs/outbox/recipient/2026-11-23-draft.md';
  const taskPath = `data/docs/backlog/planned/${a}`;
  const allowed = inspect(
    [
      draft(src, part(`example/repo:${a}`)),
      document(taskPath, '', 'task', 'example/repo'),
    ],
    ['example/repo'],
  );
  expect(allowed.issues).toEqual([]);
  expect(allowed.edges.map((e) => [e.source, e.target, e.relation])).toEqual([
    [`example/repo:${src}`, `example/repo:${taskPath}`, 'part-of'],
  ]);
  const other = draft('data/docs/outbox/other/2026-11-23-other.md');
  const ordinary = document(
    'data/docs/research/context.md',
    '',
    'document',
    'example/repo',
  );
  for (const docs of [
    [draft(src, part(ordinary.file)), ordinary],
    [draft(src, part(other.file)), other],
    [document(taskPath, part(other.file), 'task', 'example/repo'), other],
  ]) {
    expect(inspect(docs, ['example/repo']).issues[0]?.reason).toBe(
      'part-of-requires-task',
    );
  }
});

test('backlog contract allows part-of from outbox task drafts under documentation roots only and refuses backlog/outbox', async () => {
  const put = async (dir: string, file: string, content: string) => {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  };
  const taskBody =
    '---\ntitle: Parent task\ndescription: It is broken\nstatus: planned\ncreated: 2026-10-01\nupdated: 2026-10-01\n---\n';
  const draftBody = (ref: string) =>
    `---\ntitle: Outbox draft\ndescription: It is broken\nrelated:\n  - ref: ${ref}\n    relation: part-of\n---\n`;
  for (const scenario of [
    {
      documentationRoots: ['data/docs'],
      backlogRoots: ['data/docs/backlog'],
      taskFile: `data/docs/backlog/planned/${a}`,
      draftFile: 'data/docs/outbox/recipient/2026-11-23-draft.md',
    },
    {
      documentationRoots: ['docs'],
      backlogRoots: ['docs/backlog'],
      taskFile: `docs/backlog/planned/${a}`,
      draftFile: 'docs/outbox/recipient/2026-11-23-docs-draft.md',
    },
  ]) {
    const root = await tempRoot('outbox-draft-part-of-');
    await put(root, scenario.taskFile, taskBody);
    await put(root, scenario.draftFile, draftBody(`example/repo:${a}`));
    const report = await inspectBacklogContract({
      root,
      repositoryKey: 'example/repo',
      documentationRoots: scenario.documentationRoots,
      backlogRoots: scenario.backlogRoots,
    });
    expect(report.findings).toEqual([]);
    expect(report.tasks.size).toBe(1);
    const entry = report.relationDocuments.find(
      (item) => item.file === scenario.draftFile,
    );
    expect(entry?.kind).toBe('document');
    expect(entry?.outboxDraft).toBe(true);
    expect(report.taskRelations.edges.map((e) => [e.source, e.target])).toEqual([
      [`example/repo:${scenario.draftFile}`, `example/repo:${scenario.taskFile}`],
    ]);
  }
  const retiredRoot = await tempRoot('outbox-retired-path-');
  await put(retiredRoot, `docs/backlog/planned/${a}`, taskBody);
  await put(
    retiredRoot,
    'docs/backlog/outbox/recipient/2026-11-23-backlog-draft.md',
    draftBody(`example/repo:${a}`),
  );
  const retiredReport = await inspectBacklogContract({
    root: retiredRoot,
    repositoryKey: 'example/repo',
    documentationRoots: ['docs'],
    backlogRoots: ['docs/backlog'],
  });
  expect(retiredReport.findings.map((f) => f.reason)).toContain('outbox-canonical-path');
  const taskFile = `data/docs/backlog/planned/${a}`;
  for (const sourceFile of [
    'docs/research/2026-11-23-note.md',
    'docs/architecture/2026-11-23-arch.md',
    'data/docs/outbox/README.md',
    'data/docs/outbox/recipient/README.md',
    'data/docs/outbox/2026-11-23-flat.md',
    'data/docs/outbox/.hidden/draft.md',
    'data/docs/outbox/recipient/.draft.md',
    'data/docs/outbox/recipient/.md',
    'data/docs/outbox/recipient/nested/2026-11-23-deep.md',
    'data/docs/research/outbox/recipient/2026-11-23-note.md',
  ]) {
    const root = await tempRoot('outbox-negative-');
    await put(root, taskFile, taskBody);
    await put(root, sourceFile, draftBody(`example/repo:${a}`));
    const report = await inspectBacklogContract({
      root,
      repositoryKey: 'example/repo',
      documentationRoots: ['data/docs', 'docs'],
      backlogRoots: ['data/docs/backlog'],
    });
    expect(report.findings.map((f) => f.reason)).toEqual(['part-of-requires-task']);
    expect(
      report.relationDocuments.find((item) => item.file === sourceFile)?.outboxDraft,
    ).toBeUndefined();
  }
  for (const targetFile of [
    'data/docs/research/context.md',
    'data/docs/outbox/other/2026-11-23-other.md',
  ]) {
    const root = await tempRoot('outbox-target-negative-');
    await put(root, taskFile, taskBody);
    await put(
      root,
      targetFile,
      '---\ntitle: Non-task target\ndescription: It is broken\n---\n',
    );
    await put(
      root,
      'data/docs/outbox/recipient/2026-11-23-draft.md',
      draftBody(targetFile),
    );
    const report = await inspectBacklogContract({
      root,
      repositoryKey: 'example/repo',
      documentationRoots: ['data/docs'],
      backlogRoots: ['data/docs/backlog'],
    });
    expect(report.findings.map((f) => f.reason)).toEqual(['part-of-requires-task']);
  }
});
