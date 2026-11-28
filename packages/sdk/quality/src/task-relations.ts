import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
} from 'yaml';
import { z } from 'zod';
import { parseBacklogReference, splitReferenceValue } from './backlog-reference.ts';

export const TaskRelationKindSchema = z.enum(['related', 'part-of']);
export const TaskRelationTargetKindSchema = z.enum(['task', 'document']);
export const TypedTaskRelationSchema = z.strictObject({
  ref: z.string().min(1),
  relation: TaskRelationKindSchema,
  kind: TaskRelationTargetKindSchema.optional(),
});
export const TaskRelationSchema = TypedTaskRelationSchema.extend({
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});
export type TaskRelation = z.infer<typeof TaskRelationSchema>;
export const TaskRelationIssueSchema = z.strictObject({
  reason: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  token: z.string(),
  message: z.string().min(1),
});
export type TaskRelationIssue = z.infer<typeof TaskRelationIssueSchema>;
export const TaskRelationsResultSchema = z.strictObject({
  entries: z.array(TaskRelationSchema),
  issues: z.array(TaskRelationIssueSchema),
});
export type TaskRelationsResult = z.infer<typeof TaskRelationsResultSchema>;

/** YAML frontmatter only; positions are one-based within that input. */
export function readTaskRelations(frontmatter: string): TaskRelationsResult {
  const lineCounter = new LineCounter();
  const document = parseDocument(frontmatter, {
    version: '1.2',
    lineCounter,
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: false,
  });
  const entries: TaskRelation[] = [];
  const issues: TaskRelationIssue[] = [];
  // Unrelated fields have their own validators. Presence is a YAML key, not
  // a spelling at the start of a line: quoted keys and flow maps are equivalent.
  if (
    isMap(document.contents) &&
    !document.has('related') &&
    !document.errors.some((error) => error.code === 'MULTIPLE_DOCS')
  )
    return { entries, issues };
  const nodeAt = (path: (string | number)[]) => {
    let node: unknown = document.contents;
    let aliasOffset: number | undefined;
    for (const key of path) {
      if (isAlias(node)) {
        aliasOffset ??= node.range?.[0];
        node = node.resolve(document);
      }
      if (isMap(node)) node = node.get(key, true);
      else if (isSeq(node) && typeof key === 'number') node = node.items[key];
      else return { node: undefined, aliasOffset };
    }
    if (isAlias(node)) {
      aliasOffset ??= node.range?.[0];
      node = node.resolve(document);
    }
    return { node, aliasOffset };
  };
  const at = (path: (string | number)[]) => {
    const { node, aliasOffset } = nodeAt(path);
    const position = lineCounter.linePos(
      aliasOffset ?? (isNode(node) ? (node.range?.[0] ?? 0) : 0),
    );
    return { line: position.line, column: position.col };
  };
  for (const error of [...document.errors, ...document.warnings]) {
    const position = lineCounter.linePos(error.pos[0]);
    issues.push({
      reason: 'relations-invalid-yaml',
      line: position.line,
      column: position.col,
      token: 'related',
      message: error.message,
    });
  }
  if (issues.length > 0 || !document.has('related')) return { entries, issues };
  let raw: unknown;
  try {
    const header: unknown = document.toJS({ maxAliasCount: 100 });
    raw = z.looseObject({ related: z.unknown() }).parse(header).related;
  } catch (error) {
    issues.push({
      reason: 'relations-invalid-yaml',
      ...at(['related']),
      token: 'related',
      message: error instanceof Error ? error.message : 'YAML conversion failed',
    });
    return { entries, issues };
  }
  const list = z.array(z.unknown()).safeParse(raw);
  const values = list.success ? list.data : [raw];
  for (const [index, value] of values.entries()) {
    const position = at(list.success ? ['related', index] : ['related']);
    if (typeof value === 'string') {
      const parsed = parseBacklogReference(value);
      const { node } = nodeAt(list.success ? ['related', index] : ['related']);
      const quoted =
        isScalar(node) && (node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE');
      if (quoted && !parsed.ok && parsed.refusal.reason === 'not-a-reference') {
        issues.push({
          reason: 'prose-in-reference-field',
          ...position,
          token: value,
          message: 'related holds references; a note about them belongs in the body',
        });
        continue;
      }
      for (const ref of splitReferenceValue(value)) {
        entries.push({ ref, relation: 'related', ...position });
      }
      continue;
    }
    const typed = TypedTaskRelationSchema.safeParse(value);
    if (!typed.success) {
      issues.push({
        reason: 'invalid-task-relation',
        ...position,
        token: 'related',
        message: z.prettifyError(typed.error),
      });
      continue;
    }
    const parsedReference = parseBacklogReference(typed.data.ref);
    if (!parsedReference.ok && parsedReference.refusal.reason === 'not-a-reference') {
      issues.push({
        reason: 'invalid-task-relation',
        ...position,
        token: typed.data.ref,
        message: parsedReference.refusal.hint,
      });
      continue;
    }
    entries.push({
      ...typed.data,
      ...at(list.success ? ['related', index, 'ref'] : ['related', 'ref']),
    });
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.relation, entry.ref, entry.kind]);
    if (seen.has(key))
      issues.push({
        reason: 'duplicate-task-relation',
        line: entry.line,
        column: entry.column,
        token: entry.ref,
        message: `Duplicate ${entry.relation} reference ${entry.ref}`,
      });
    seen.add(key);
  }
  return { entries, issues };
}
