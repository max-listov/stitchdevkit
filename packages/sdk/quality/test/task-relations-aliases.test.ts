import { expect, test } from 'bun:test';
import { planTaskOf } from '../src/plan-tasks.ts';
import { readTaskRelations } from '../src/task-relations.ts';

const ref = '2026-11-05-parent.md';
test('a legacy string alias retains its reference and use coordinates', () => {
  const header = `reference: &r ${ref}\nrelated: [*r]`;
  expect(readTaskRelations(header)).toEqual({
    entries: [{ ref, relation: 'related', line: 2, column: 11 }],
    issues: [],
  });
  expect(planTaskOf('child.md', 'planned', `---\n${header}\n---\n`)?.parents).toEqual([]);
});

for (const [about, header, token] of [
  ['entry', `reference: &r {ref: ${ref}, relation: part-of}\nrelated: [*r]`, '*r'],
  [
    'container',
    `references: &refs [{ref: ${ref}, relation: part-of}]\nrelated: *refs`,
    '*refs',
  ],
  ['ref', `reference: &r ${ref}\nrelated: [{ref: *r, relation: part-of}]`, '*r'],
]) {
  test(`a ${about} alias resolves in context and points to its source use`, () => {
    const parsed = readTaskRelations(header ?? '');
    expect(parsed.issues).toEqual([]);
    expect(parsed.entries).toHaveLength(1);
    const entry = parsed.entries[0];
    expect(entry?.ref).toBe(ref);
    expect(entry?.relation).toBe('part-of');
    if (!entry) throw new Error('missing-relation');
    expect(header?.split('\n')[entry.line - 1]?.slice(entry.column - 1)).toStartWith(
      token ?? '',
    );
    expect(planTaskOf('child.md', 'planned', `---\n${header}\n---\n`)?.parents).toEqual([
      ref,
    ]);
  });
}

test('unknown and excessive aliases refuse explicitly; a cyclic value is not a relation', () => {
  const many = Array.from({ length: 101 }, () => '*r').join(', ');
  for (const header of [
    'related: [*missing]',
    `reference: &r {ref: ${ref}, relation: part-of}\nrelated: [${many}]`,
    'related: &cycle [*cycle]',
  ]) {
    const result = readTaskRelations(header);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.entries).toEqual([]);
    expect(planTaskOf('child.md', 'planned', `---\n${header}\n---\n`)).toBeNull();
  }
});
