import { isNode } from 'yaml';
import { z } from 'zod';
import { SemanticVersionSchema } from '../../src/semantic-version.ts';
import { parseBacklogReference, splitReferenceValue } from './backlog-reference.ts';
import { parseTaskHeader, type TaskHeader } from './task-header.ts';
import {
  TaskResultIdentitySchema,
  TaskResultTaskIdentitySchema,
} from './task-result-contract.ts';

const ReleaseCoordinatesSchema = z.strictObject({
  task: z.string().min(1),
  project: z.string().regex(/^\S+$/),
  registry: z.string().regex(/^\S+$/),
  package: z.string().regex(/^\S+$/),
});
/** Historical exact mode intentionally has no added discriminator or defaults. */
export const ExactReleaseRequirementSchema = ReleaseCoordinatesSchema.extend({
  version: SemanticVersionSchema,
});
export const TaskResultReleaseRequirementSchema = ReleaseCoordinatesSchema.extend({
  requires: z.literal('task-result'),
  result: TaskResultIdentitySchema,
  after: SemanticVersionSchema.optional(),
}).superRefine((value, context) => {
  if (
    value.result.task.kind === 'task-address' &&
    value.result.task.address !== value.task
  )
    context.addIssue({
      code: 'custom',
      path: ['result', 'task'],
      message: 'task-address result identity must match the declared task edge',
    });
});
export const WorkItemReleaseRequirementSchema = ReleaseCoordinatesSchema.extend({
  requires: z.literal('work-item'),
  workItem: TaskResultTaskIdentitySchema,
  after: SemanticVersionSchema.optional(),
}).superRefine((value, context) => {
  if (value.workItem.kind === 'task-address' && value.workItem.address !== value.task)
    context.addIssue({
      code: 'custom',
      path: ['workItem'],
      message: 'task-address workItem identity must match the declared task edge',
    });
});
export const ReleaseRequirementSchema = z.union([
  ExactReleaseRequirementSchema,
  TaskResultReleaseRequirementSchema,
  WorkItemReleaseRequirementSchema,
]);
export type TaskResultReleaseRequirement = z.infer<
  typeof TaskResultReleaseRequirementSchema
>;
export type WorkItemReleaseRequirement = z.infer<typeof WorkItemReleaseRequirementSchema>;
export type ReleaseRequirement = z.infer<typeof ReleaseRequirementSchema>;

export const ReleaseRequirementsIssueSchema = z.strictObject({
  reason: z.enum([
    'release-requirements-invalid-yaml',
    'release-requirement-duplicate-field',
    'release-requirements-not-a-list',
    'release-requirement-invalid',
    'release-requirement-missing-edge',
    'release-requirements-invalid-dependencies',
  ]),
  field: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  message: z.string(),
});
export type ReleaseRequirementsIssue = z.infer<typeof ReleaseRequirementsIssueSchema>;

export const ReleaseRequirementsResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('absent') }),
  z.strictObject({
    status: z.literal('valid'),
    requirements: z.array(ReleaseRequirementSchema).min(1),
  }),
  z.strictObject({
    status: z.literal('invalid'),
    issues: z.array(ReleaseRequirementsIssueSchema).min(1),
  }),
]);
export type ReleaseRequirementsResult = z.infer<typeof ReleaseRequirementsResultSchema>;

const HeaderSchema = z.looseObject({
  'release-requirements': z.unknown().optional(),
  'depends-on': z.unknown().optional(),
  'blocked-by': z.unknown().optional(),
});
const DependencySchema = z.union([z.string(), z.array(z.string())]);

/**
 * Read YAML frontmatter, without Markdown fences. Positions are one-based within
 * that input. No partial coordinates escape an invalid document; a requirement
 * strengthens an exact declared task edge, never creates one. YAML 1.2 handles
 * quoting, comments, block/flow collections and duplicate keys for every caller.
 */
export function readReleaseRequirements(frontmatter: string): ReleaseRequirementsResult {
  return releaseRequirementsOf(parseTaskHeader(frontmatter));
}

export function releaseRequirementsOf(header: TaskHeader): ReleaseRequirementsResult {
  const { document, lines: lineCounter } = header;
  const syntaxIssues: ReleaseRequirementsIssue[] = [
    ...document.errors,
    ...document.warnings,
  ].map((error) => ({
    reason:
      error.code === 'DUPLICATE_KEY'
        ? 'release-requirement-duplicate-field'
        : 'release-requirements-invalid-yaml',
    field: 'release-requirements',
    line: lineCounter.linePos(error.pos[0]).line,
    column: lineCounter.linePos(error.pos[0]).col,
    message: error.message,
  }));
  if (syntaxIssues.length > 0) return { status: 'invalid', issues: syntaxIssues };

  function issue(
    reason: ReleaseRequirementsIssue['reason'],
    path: (string | number)[],
    message: string,
  ): ReleaseRequirementsIssue {
    const node = document.getIn(path, true);
    const parent = document.getIn(path.slice(0, -1), true);
    const offset = isNode(node)
      ? node.range?.[0]
      : isNode(parent)
        ? parent.range?.[0]
        : undefined;
    const position = lineCounter.linePos(offset ?? 0);
    return {
      reason,
      field: path.join('.'),
      line: position.line,
      column: position.col,
      message,
    };
  }

  let raw: unknown;
  try {
    raw = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    return {
      status: 'invalid',
      issues: [
        issue(
          'release-requirements-invalid-yaml',
          [],
          error instanceof Error ? error.message : 'YAML conversion failed',
        ),
      ],
    };
  }
  if (raw === null) return { status: 'absent' };
  const fields = HeaderSchema.safeParse(raw);
  if (!fields.success) {
    return {
      status: 'invalid',
      issues: [
        issue(
          'release-requirements-invalid-yaml',
          [],
          'Task frontmatter must be a YAML mapping',
        ),
      ],
    };
  }
  if (!document.has('release-requirements')) return { status: 'absent' };
  const list = z.array(z.unknown()).min(1).safeParse(fields.data['release-requirements']);
  if (!list.success) {
    return {
      status: 'invalid',
      issues: [
        issue(
          'release-requirements-not-a-list',
          ['release-requirements'],
          'release-requirements must be a non-empty YAML sequence',
        ),
      ],
    };
  }

  const issues: ReleaseRequirementsIssue[] = [];
  const edges = new Set<string>();
  for (const field of ['depends-on', 'blocked-by']) {
    const value = fields.data[field];
    if (value === undefined) continue;
    const parsed = DependencySchema.safeParse(value);
    if (!parsed.success) {
      issues.push(
        issue(
          'release-requirements-invalid-dependencies',
          [field],
          `${field} must be a string or a sequence of strings`,
        ),
      );
      continue;
    }
    const values = typeof parsed.data === 'string' ? [parsed.data] : parsed.data;
    for (const entry of values.flatMap(splitReferenceValue)) edges.add(entry);
  }
  const requirements: z.infer<typeof ReleaseRequirementSchema>[] = [];
  for (const [index, value] of list.data.entries()) {
    const path: (string | number)[] = ['release-requirements', index];
    const parsed = ReleaseRequirementSchema.safeParse(value);
    if (!parsed.success) {
      issues.push(
        issue(
          'release-requirement-invalid',
          path,
          `Expected exact task/project/registry/package/version, requires: task-result with immutable result identity, or requires: work-item with workItem identity and optional measured after; ${z.prettifyError(parsed.error)}`,
        ),
      );
      continue;
    }
    const reference = parseBacklogReference(parsed.data.task);
    if (
      !reference.ok ||
      (reference.reference.kind !== 'task' &&
        reference.reference.kind !== 'foreign-task') ||
      !edges.has(parsed.data.task)
    ) {
      issues.push(
        issue(
          'release-requirement-missing-edge',
          [...path, 'task'],
          `${parsed.data.task} must be an exact task reference declared in depends-on or blocked-by`,
        ),
      );
      continue;
    }
    requirements.push(parsed.data);
  }
  return issues.length > 0
    ? { status: 'invalid', issues }
    : { status: 'valid', requirements };
}
