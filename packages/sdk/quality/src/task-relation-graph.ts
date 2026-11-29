import { z } from 'zod';
import { parseBacklogReference } from './backlog-reference.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';
import { membershipComponents } from './task-membership-components.ts';
import {
  TaskRelationIssueSchema,
  TaskRelationSchema,
  TaskRelationTargetKindSchema,
} from './task-relations.ts';

export const RelationDocumentSchema = z
  .strictObject({
    repository: z.string().min(1),
    file: RepositoryRelativePathSchema,
    kind: TaskRelationTargetKindSchema,
    outboxDraft: z.literal(true).optional(),
    relations: z.array(TaskRelationSchema),
  })
  .refine((doc) => !(doc.kind === 'task' && doc.outboxDraft === true), {
    message: 'task document cannot also be marked as outboxDraft',
  });
export type RelationDocument = z.infer<typeof RelationDocumentSchema>;
export const ResolvedTaskRelationSchema = z.strictObject({
  source: z.string(),
  target: z.string(),
  relation: z.enum(['related', 'part-of']),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});
export type ResolvedTaskRelation = z.infer<typeof ResolvedTaskRelationSchema>;
export const RelationGraphIssueSchema = TaskRelationIssueSchema.extend({
  source: z.string(),
});
export const TaskRelationGraphSchema = z.strictObject({
  edges: z.array(ResolvedTaskRelationSchema),
  issues: z.array(RelationGraphIssueSchema),
  unresolved: z.array(
    z.strictObject({
      source: z.string(),
      ref: z.string(),
      relation: z.enum(['related', 'part-of']),
      kind: TaskRelationTargetKindSchema.optional(),
    }),
  ),
});
export type TaskRelationGraph = z.infer<typeof TaskRelationGraphSchema>;

export function relationDocumentId(
  document: Pick<RelationDocument, 'repository' | 'file'>,
): string {
  return `${document.repository}:${document.file}`;
}

function documentIndex(documents: readonly RelationDocument[]) {
  const names = new Map<string, RelationDocument[]>();
  const paths = new Map<string, RelationDocument[]>();
  const add = (
    index: Map<string, RelationDocument[]>,
    key: string,
    document: RelationDocument,
  ) => {
    const matches = index.get(key);
    if (matches) matches.push(document);
    else index.set(key, [document]);
  };
  for (const document of documents) {
    const file = document.file;
    const name = file.split('/').at(-1);
    for (const kind of [undefined, document.kind]) {
      add(names, JSON.stringify([document.repository, name, kind]), document);
      add(paths, JSON.stringify([document.repository, file, kind]), document);
    }
  }
  return { names, paths };
}

/** Only repositories explicitly declared complete can prove a missing target. */
export function inspectTaskRelationGraph(input: {
  documents: readonly RelationDocument[];
  completeRepositories: readonly string[];
  /**
   * When a private working repository owns the canonical backlog for a paired product source
   * repository, `productRepository:task.md` task edges resolve against `backlogRepository`.
   */
  pairedProductBacklog?: {
    readonly productRepository: string;
    readonly backlogRepository: string;
  };
}): TaskRelationGraph {
  const graph: TaskRelationGraph = { edges: [], issues: [], unresolved: [] };
  const complete = new Set(input.completeRepositories);
  const index = documentIndex(input.documents);
  const paired = input.pairedProductBacklog;
  for (const document of input.documents) {
    const source = relationDocumentId(document);
    const seen = new Set<string>();
    for (const entry of document.relations) {
      const issue = (reason: string, message: string) =>
        graph.issues.push({
          source,
          reason,
          message,
          line: entry.line,
          column: entry.column,
          token: entry.ref,
        });
      const parsed = parseBacklogReference(entry.ref);
      if (!parsed.ok) {
        if (parsed.refusal.reason !== 'not-a-reference' || entry.relation === 'part-of') {
          issue(parsed.refusal.reason, parsed.refusal.hint);
        }
        continue;
      }
      const ref = parsed.reference;
      const rawRepository =
        ref.kind === 'foreign-task' || ref.kind === 'foreign-path'
          ? ref.key
          : document.repository;
      const repository =
        ref.kind === 'foreign-task' &&
        paired !== undefined &&
        rawRepository === paired.productRepository
          ? paired.backlogRepository
          : rawRepository;
      const named = ref.kind === 'task' || ref.kind === 'foreign-task';
      const targetName = named ? ref.name : ref.path;
      if (!complete.has(repository)) {
        graph.unresolved.push({
          source,
          ref: entry.ref,
          relation: entry.relation,
          ...(entry.kind === undefined ? {} : { kind: entry.kind }),
        });
        continue;
      }
      const matches =
        (named ? index.names : index.paths).get(
          JSON.stringify([repository, targetName, entry.kind]),
        ) ?? [];
      if (matches.length !== 1) {
        if (matches.length === 0) {
          issue(
            'unknown-relation-target',
            `Reference ${entry.ref} resolves to 0 documents`,
          );
        } else {
          const taskMatches = matches.filter((item) => item.kind === 'task');
          const docMatches = matches.filter((item) => item.kind === 'document');
          const disambiguatable =
            entry.kind === undefined &&
            taskMatches.length === 1 &&
            docMatches.length >= 1;
          issue(
            'ambiguous-relation-target',
            disambiguatable
              ? entry.relation === 'part-of'
                ? `Reference ${entry.ref} resolves to ${matches.length} documents (${matches.map((item) => item.file).join(', ')}); write { ref: ${entry.ref}, relation: part-of, kind: task } to select the task`
                : `Reference ${entry.ref} resolves to ${matches.length} documents (${matches.map((item) => item.file).join(', ')}); write { ref: ${entry.ref}, relation: ${entry.relation}, kind: task } for the task or use the full document path`
              : `Reference ${entry.ref} resolves to ${matches.length} documents`,
          );
        }
        continue;
      }
      const targetDocument = matches[0];
      if (!targetDocument) continue;
      const target = relationDocumentId(targetDocument);
      if (source === target) {
        issue('self-task-relation', 'A document cannot reference itself');
        continue;
      }
      if (
        entry.relation === 'part-of' &&
        ((document.kind !== 'task' && document.outboxDraft !== true) ||
          targetDocument.kind !== 'task')
      ) {
        issue(
          'part-of-requires-task',
          'part-of requires a task or outbox task draft source and a task target',
        );
        continue;
      }
      const key = JSON.stringify([entry.relation, target]);
      if (seen.has(key)) {
        issue('duplicate-task-relation', 'Duplicate resolved relation');
        continue;
      }
      seen.add(key);
      graph.edges.push({
        source,
        target,
        relation: entry.relation,
        line: entry.line,
        column: entry.column,
      });
    }
  }
  const membership = graph.edges.filter((edge) => edge.relation === 'part-of');
  const components = membershipComponents(membership);
  for (const edge of membership) {
    if (components.get(edge.source) !== components.get(edge.target)) continue;
    graph.issues.push({
      source: edge.source,
      reason: 'part-of-cycle',
      message: `part-of edge ${edge.source} → ${edge.target} participates in a cycle`,
      token: edge.target,
      line: edge.line,
      column: edge.column,
    });
  }
  return graph;
}
