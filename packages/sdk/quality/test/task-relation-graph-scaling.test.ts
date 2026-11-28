import { expect, test } from 'bun:test';
import {
  inspectTaskRelationGraph,
  type RelationDocument,
} from '../src/task-relation-graph.ts';

const file = (i: number) => `docs/backlog/inbox/2032-04-01-work-${i}.md`;
function document(i: number, parents: number[] = []): RelationDocument {
  return {
    repository: 'acme/shop',
    file: file(i),
    kind: 'task',
    relations: parents.map((parent, position) => ({
      ref: `2032-04-01-work-${parent}.md`,
      relation: 'part-of',
      line: position + 1,
      column: 7,
    })),
  };
}
const inspect = (documents: RelationDocument[]) =>
  inspectTaskRelationGraph({ documents, completeRepositories: ['acme/shop'] });

test('valid relation corpus resolves every target with linear document reads', () => {
  const size = 8000;
  let fileReads = 0;
  const documents = Array.from({ length: size }, (_, i) => ({
    ...document(i, i % 4 === 0 ? [i + 1] : []),
    get file() {
      fileReads += 1;
      return file(i);
    },
  }));
  const graph = inspect(documents);
  expect(graph.edges).toHaveLength(2000);
  expect(graph.issues).toEqual([]);
  expect(graph.unresolved).toEqual([]);
  expect(fileReads).toBeLessThanOrEqual(size * 4);
});

test('a deep membership chain needs no recursive or per-edge reachability walk', () => {
  const size = 20_000;
  const graph = inspect(
    Array.from({ length: size }, (_, i) => document(i, i + 1 < size ? [i + 1] : [])),
  );
  expect(graph.edges).toHaveLength(size - 1);
  expect(graph.issues).toEqual([]);
});

test('many parents and many children preserve direct M:N membership', () => {
  const size = 8000;
  const graph = inspect([
    document(
      0,
      Array.from({ length: size }, (_, i) => i + 1),
    ),
    ...Array.from({ length: size }, (_, i) => document(i + 1, [size + 1])),
    document(size + 1),
  ]);
  expect(graph.edges).toHaveLength(size * 2);
  expect(graph.issues).toEqual([]);
});

test('only edges within a strongly connected membership component carry cycle issues', () => {
  const graph = inspect([
    document(0, [1]),
    document(1, [2, 3]),
    document(2, [1]),
    document(3, [4]),
    document(4, [3, 5]),
    document(5),
  ]);
  expect(graph.edges).toHaveLength(7);
  expect(graph.issues).toEqual(
    [
      { source: 1, target: 2 },
      { source: 2, target: 1 },
      { source: 3, target: 4 },
      { source: 4, target: 3 },
    ].map(({ source, target }) => ({
      source: `acme/shop:${file(source)}`,
      reason: 'part-of-cycle',
      message: `part-of edge acme/shop:${file(source)} → acme/shop:${file(target)} participates in a cycle`,
      token: `acme/shop:${file(target)}`,
      line: 1,
      column: 7,
    })),
  );
});

test('path and basename indexes keep distinct ambiguity and repository completeness', () => {
  const origin = document(0);
  const targetPath = 'docs/research/2032-04-01-work-1.md';
  origin.relations = [
    { ref: '2032-04-01-work-1.md', relation: 'part-of', line: 10, column: 2 },
    { ref: targetPath, relation: 'part-of', line: 11, column: 3 },
    {
      ref: 'foreign/shop:2032-04-01-work-1.md',
      relation: 'part-of',
      line: 12,
      column: 4,
    },
  ];
  const graph = inspect([
    origin,
    { ...document(1), file: targetPath },
    { ...document(1), file: 'docs/backlog/done/2032-04-01-work-1.md' },
    { ...document(1), repository: 'foreign/shop' },
  ]);
  expect(graph.issues).toEqual([
    {
      source: `acme/shop:${file(0)}`,
      reason: 'ambiguous-relation-target',
      message: 'Reference 2032-04-01-work-1.md resolves to 2 documents',
      token: '2032-04-01-work-1.md',
      line: 10,
      column: 2,
    },
  ]);
  expect(graph.edges).toEqual([
    {
      source: `acme/shop:${file(0)}`,
      target: `acme/shop:${targetPath}`,
      relation: 'part-of',
      line: 11,
      column: 3,
    },
  ]);
  expect(graph.unresolved).toEqual([
    {
      source: `acme/shop:${file(0)}`,
      ref: 'foreign/shop:2032-04-01-work-1.md',
      relation: 'part-of',
    },
  ]);
});
