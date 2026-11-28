import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isArchivedBacklogFile } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import {
  inspectTaskRelationGraph,
  type RelationDocument,
  relationDocumentId,
} from './task-relation-graph.ts';

/** Grammar findings the per-file reference lane owns, with the safe repairs it makes. */
const OWNED_BY_REFERENCE_LANE = [
  'stage-in-reference',
  'malformed-task-name',
  'empty-key',
  'empty-target',
  'whitespace',
  'empty',
];

/** The repository file a `related` entry names, when the path is spelled exactly as one. */
function linkedPath(ref: string, repositoryKey: string): string | null {
  const parsed = parseBacklogReference(ref);
  if (!parsed.ok) return null;
  const { reference } = parsed;
  const local =
    reference.kind === 'local-path' ||
    (reference.kind === 'foreign-path' && reference.key === repositoryKey);
  if (!local) return null;
  const file = reference.path;
  const segments = file.split('/');
  return file.endsWith('.md') ||
    path.posix.isAbsolute(file) ||
    path.posix.normalize(file) !== file ||
    file.endsWith('/') ||
    segments.includes('..') ||
    segments.includes('.git')
    ? null
    : file;
}

/**
 * A `related` path may name a file the contract does not read, such as a JSON fixture. It is
 * no document of the corpus, so it is a target only while it is a file inside the repository.
 */
export async function linkedFiles(input: {
  root: string;
  relationDocuments: readonly RelationDocument[];
  externalDocuments: readonly RelationDocument[];
  repositoryKey: string;
}): Promise<RelationDocument[]> {
  const known = new Set(
    [...input.relationDocuments, ...input.externalDocuments]
      .filter(({ repository }) => repository === input.repositoryKey)
      .map(({ file }) => file),
  );
  const files = new Set<string>();
  for (const document of input.relationDocuments)
    for (const { ref, relation } of document.relations) {
      const file = relation === 'related' ? linkedPath(ref, input.repositoryKey) : null;
      if (file !== null && !known.has(file)) files.add(file);
    }
  const root = await realpath(input.root);
  const linked: RelationDocument[] = [];
  for (const file of files) {
    // tolerates: a path that resolves to nothing; the graph names it unknown-relation-target.
    const target = await realpath(path.join(root, file)).catch(() => null);
    if (target === null || !target.startsWith(`${root}${path.sep}`)) continue;
    if ((await stat(target)).isFile())
      linked.push({
        repository: input.repositoryKey,
        file,
        kind: 'document',
        relations: [],
      });
  }
  return linked;
}

/**
 * Walk the relation graph and add what the per-file lanes could not see: a
 * relation that points nowhere, or at something that is not there.
 */
export function inspectRelationGraph(input: {
  relationDocuments: readonly RelationDocument[];
  externalDocuments: readonly RelationDocument[];
  repositoryKey: string;
  sourceRepositoryId?: string;
  completeRepositories: readonly string[];
  backlogRoots: readonly string[];
  findings: BacklogFinding[];
  unsettleable: BacklogFinding[];
}) {
  const pairedProductBacklog =
    input.sourceRepositoryId !== undefined &&
    input.sourceRepositoryId !== input.repositoryKey
      ? {
          productRepository: input.sourceRepositoryId,
          backlogRepository: input.repositoryKey,
        }
      : undefined;
  const taskRelations = inspectTaskRelationGraph({
    documents: [...input.relationDocuments, ...input.externalDocuments],
    completeRepositories: [input.repositoryKey, ...input.completeRepositories],
    ...(pairedProductBacklog === undefined ? {} : { pairedProductBacklog }),
  });
  const own = new Map(
    input.relationDocuments.map((document) => [
      relationDocumentId(document),
      document.file,
    ]),
  );
  const { findings, unsettleable } = input;
  for (const issue of taskRelations.issues) {
    const file = own.get(issue.source);
    if (file === undefined) continue;
    // The per-file reference lane owns grammar findings and their safe repairs.
    if (OWNED_BY_REFERENCE_LANE.includes(issue.reason)) continue;
    if (
      [...findings, ...unsettleable].some(
        (finding) =>
          finding.file === file &&
          finding.line === issue.line + 1 &&
          finding.token === issue.token,
      )
    )
      continue;
    const target = isArchivedBacklogFile(file, input.backlogRoots)
      ? unsettleable
      : findings;
    target.push({
      file,
      line: issue.line + 1,
      token: issue.token,
      reason: issue.reason,
      hint: issue.message,
      repairable: false,
    });
  }
  return taskRelations;
}
