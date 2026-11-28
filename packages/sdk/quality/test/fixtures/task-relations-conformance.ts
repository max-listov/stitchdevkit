import type { TaskRelation } from '../../src/task-relations.ts';

/** Hand-authored expectations for the published YAML boundary. */
export const TASK_RELATIONS_CONFORMANCE: readonly {
  about: string;
  frontmatter: string;
  entries: readonly Pick<TaskRelation, 'ref' | 'relation' | 'kind'>[];
  reasons: readonly string[];
}[] = [
  {
    about: 'Alias resolves a typed relation in document context',
    frontmatter: 'reference: &r {ref: 2026-09-01-a.md, relation: part-of}\nrelated: [*r]',
    entries: [{ ref: '2026-09-01-a.md', relation: 'part-of' }],
    reasons: [],
  },
  {
    about: 'Quoted mapping key',
    frontmatter: '"related": [{ref: 2026-09-01-a.md, relation: part-of}]',
    entries: [{ ref: '2026-09-01-a.md', relation: 'part-of' }],
    reasons: [],
  },
  {
    about: 'Flow mapping header',
    frontmatter: '{related: [{ref: 2026-09-01-a.md, relation: part-of}]}',
    entries: [{ ref: '2026-09-01-a.md', relation: 'part-of' }],
    reasons: [],
  },
  {
    about: 'Legacy scalar',
    frontmatter: 'related: 2026-09-01-a.md',
    entries: [{ ref: '2026-09-01-a.md', relation: 'related' }],
    reasons: [],
  },
  {
    about: 'Legacy comma scalar',
    frontmatter: 'related: 2026-09-01-a.md, other/repo:2026-09-01-b.md',
    entries: [
      { ref: '2026-09-01-a.md', relation: 'related' },
      { ref: 'other/repo:2026-09-01-b.md', relation: 'related' },
    ],
    reasons: [],
  },
  {
    about: 'Legacy block list includes documents',
    frontmatter: 'related:\n  - docs/research/context.md\n  - 2026-09-01-a.md',
    entries: [
      { ref: 'docs/research/context.md', relation: 'related' },
      { ref: '2026-09-01-a.md', relation: 'related' },
    ],
    reasons: [],
  },
  {
    about: 'Legacy flow list',
    frontmatter: 'related: [2026-09-01-a.md, other/repo:2026-09-01-b.md]',
    entries: [
      { ref: '2026-09-01-a.md', relation: 'related' },
      { ref: 'other/repo:2026-09-01-b.md', relation: 'related' },
    ],
    reasons: [],
  },
  {
    about: 'Mixed block list',
    frontmatter:
      'related:\n  - docs/research/context.md\n  - ref: 2026-09-01-a.md\n    relation: part-of',
    entries: [
      { ref: 'docs/research/context.md', relation: 'related' },
      { ref: '2026-09-01-a.md', relation: 'part-of' },
    ],
    reasons: [],
  },
  {
    about: 'Mixed flow list',
    frontmatter:
      'related: [2026-09-01-a.md, {ref: other/repo:2026-09-01-b.md, relation: part-of}]',
    entries: [
      { ref: '2026-09-01-a.md', relation: 'related' },
      { ref: 'other/repo:2026-09-01-b.md', relation: 'part-of' },
    ],
    reasons: [],
  },
  {
    about: 'Typed target kind disambiguates a task without a lifecycle path',
    frontmatter:
      'related: [{ref: 2026-09-01-a.md, relation: part-of, kind: task}, {ref: 2026-09-01-a.md, relation: related, kind: document}]',
    entries: [
      { ref: '2026-09-01-a.md', relation: 'part-of', kind: 'task' },
      { ref: '2026-09-01-a.md', relation: 'related', kind: 'document' },
    ],
    reasons: [],
  },
  {
    about: 'Unknown target kind is refused',
    frontmatter: 'related: [{ref: 2026-09-01-a.md, relation: related, kind: research}]',
    entries: [],
    reasons: ['invalid-task-relation'],
  },
  {
    about: 'Unknown relation',
    frontmatter: 'related: [{ref: 2026-09-01-a.md, relation: parent}]',
    entries: [],
    reasons: ['invalid-task-relation'],
  },
  {
    about: 'Malformed entry',
    frontmatter: 'related: [12, {relation: part-of}]',
    entries: [],
    reasons: ['invalid-task-relation', 'invalid-task-relation'],
  },
  {
    about: 'Duplicate',
    frontmatter: 'related: [2026-09-01-a.md, {ref: 2026-09-01-a.md, relation: related}]',
    entries: [
      { ref: '2026-09-01-a.md', relation: 'related' },
      { ref: '2026-09-01-a.md', relation: 'related' },
    ],
    reasons: ['duplicate-task-relation'],
  },
];
