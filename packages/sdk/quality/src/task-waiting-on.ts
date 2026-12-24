import { isAlias, isMap, isNode, isSeq } from 'yaml';
import { z } from 'zod';
import { parseTaskHeader, type TaskHeader } from './task-header.ts';

export const TaskWaitingOnWhoSchema = z.enum(['owner', 'session', 'event', 'task']);
export type TaskWaitingOnWho = z.infer<typeof TaskWaitingOnWhoSchema>;

/** Optional data stays absent; presentation defaults belong to the consumer. */
export const TaskWaitingOnSchema = z.strictObject({
  who: z.string().trim().pipe(TaskWaitingOnWhoSchema),
  address: z.string().optional(),
  what: z.string().trim().min(1).max(300),
  detail: z.string().max(1000).optional(),
  since: z.string().optional(),
  recorded: z.string().optional(),
  until: z.string().optional(),
});
export type TaskWaitingOn = z.infer<typeof TaskWaitingOnSchema>;

export const TaskWaitingOnIssueSchema = z.strictObject({
  reason: z.enum([
    'waiting-on-invalid-yaml',
    'waiting-on-not-a-list',
    'waiting-on-invalid-entry',
  ]),
  path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  message: z.string().min(1),
  raw: z.string(),
});
export type TaskWaitingOnIssue = z.infer<typeof TaskWaitingOnIssueSchema>;

export const TaskWaitingOnAcceptedSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  value: TaskWaitingOnSchema,
});
export type TaskWaitingOnAccepted = z.infer<typeof TaskWaitingOnAcceptedSchema>;

export const TaskWaitingOnRejectedSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  /** Exact source slice rather than a potentially cyclic YAML value. */
  raw: z.string(),
  issues: z.array(TaskWaitingOnIssueSchema).min(1),
});
export type TaskWaitingOnRejected = z.infer<typeof TaskWaitingOnRejectedSchema>;

export const TaskWaitingOnResultSchema = z
  .strictObject({
    status: z.enum(['absent', 'valid', 'invalid']),
    accepted: z.array(TaskWaitingOnAcceptedSchema),
    rejected: z.array(TaskWaitingOnRejectedSchema),
    /** Syntax and container failures cannot be attributed to one list entry. */
    errors: z.array(TaskWaitingOnIssueSchema),
  })
  .superRefine((value, context) => {
    const invalid = value.rejected.length > 0 || value.errors.length > 0;
    if (
      (value.status === 'invalid') !== invalid ||
      (value.status === 'absent' && value.accepted.length > 0)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Status must preserve every rejected entry and document error',
      });
    }
  });
export type TaskWaitingOnResult = z.infer<typeof TaskWaitingOnResultSchema>;

/**
 * YAML frontmatter without Markdown fences. Coordinates are one-based in this
 * input. A mixed list retains valid entries and their original indices while
 * remaining invalid as a whole. No filesystem, Bun runtime or coercion is used.
 */
export function readTaskWaitingOn(frontmatter: string): TaskWaitingOnResult {
  return taskWaitingOnOf(parseTaskHeader(frontmatter));
}

export function taskWaitingOnOf(header: TaskHeader): TaskWaitingOnResult {
  const { text: frontmatter, document, lines: counter } = header;
  const accepted: TaskWaitingOnAccepted[] = [];
  const rejected: TaskWaitingOnRejected[] = [];
  const errors: TaskWaitingOnIssue[] = [];
  // Other header fields have their own validators. An absent wait is not an
  // authority to refuse their syntax or prevent a mechanical repair of them.
  if (
    isMap(document.contents) &&
    !document.has('waiting-on') &&
    !document.errors.some((error) => error.code === 'MULTIPLE_DOCS')
  )
    return { status: 'absent', accepted, rejected, errors };
  const result = (): TaskWaitingOnResult => ({
    status: errors.length || rejected.length ? 'invalid' : 'valid',
    accepted,
    rejected,
    errors,
  });
  const nodeAt = (path: TaskWaitingOnIssue['path']): unknown => {
    let node: unknown = document.contents;
    for (const part of path) {
      if (isAlias(node)) node = node.resolve(document);
      if (isMap(node)) node = node.get(part, true);
      else if (isSeq(node) && typeof part === 'number') node = node.items[part];
      else return undefined;
    }
    return node;
  };
  const issue = (
    reason: TaskWaitingOnIssue['reason'],
    path: TaskWaitingOnIssue['path'],
    message: string,
    offset?: number,
  ): TaskWaitingOnIssue => {
    const node = nodeAt(path);
    const parent = nodeAt(path.slice(0, -1));
    const position = counter.linePos(
      offset ??
        (isNode(node) ? node.range?.[0] : undefined) ??
        (isNode(parent) ? parent.range?.[0] : undefined) ??
        0,
    );
    const sourceNode = isNode(node) ? node : parent;
    const raw =
      reason === 'waiting-on-invalid-yaml' || !isNode(sourceNode) || !sourceNode.range
        ? frontmatter
        : frontmatter.slice(sourceNode.range[0], sourceNode.range[2]);
    return { reason, path, line: position.line, column: position.col, message, raw };
  };
  for (const error of [...document.errors, ...document.warnings]) {
    errors.push(
      issue('waiting-on-invalid-yaml', ['waiting-on'], error.message, error.pos[0]),
    );
  }
  if (errors.length) return result();
  if (document.contents === null) return { status: 'absent', accepted, rejected, errors };
  if (!isMap(document.contents)) {
    errors.push(issue('waiting-on-invalid-yaml', [], 'Frontmatter must be a mapping'));
    return result();
  }
  if (!document.has('waiting-on'))
    return { status: 'absent', accepted, rejected, errors };
  const declaredList = document.get('waiting-on', true);
  const list = isAlias(declaredList) ? declaredList.resolve(document) : declaredList;
  if (!isSeq(list)) {
    errors.push(
      issue(
        'waiting-on-not-a-list',
        ['waiting-on'],
        'waiting-on must be a YAML sequence',
      ),
    );
    return result();
  }
  // The YAML library bounds alias expansion before any domain value is inspected.
  let values: unknown;
  try {
    const header: unknown = document.toJS({ maxAliasCount: 100 });
    const parsed = z.looseObject({ 'waiting-on': z.array(z.unknown()) }).parse(header);
    values = parsed['waiting-on'];
  } catch (error) {
    errors.push(
      issue(
        'waiting-on-invalid-yaml',
        ['waiting-on'],
        error instanceof Error ? error.message : 'YAML conversion failed',
      ),
    );
    return result();
  }
  const entries = z.array(z.unknown()).parse(values);
  for (const [index, raw] of entries.entries()) {
    const parsed = TaskWaitingOnSchema.safeParse(raw);
    if (parsed.success) {
      accepted.push({ index, value: parsed.data });
      continue;
    }
    const node = list.items[index];
    const rawSource =
      isNode(node) && node.range
        ? frontmatter.slice(node.range[0], node.range[2])
        : 'null';
    rejected.push({
      index,
      raw: rawSource,
      issues: parsed.error.issues.flatMap((failure) => {
        const tail = failure.path.flatMap((part) =>
          typeof part === 'string' || typeof part === 'number' ? [part] : [],
        );
        const paths =
          failure.code === 'unrecognized_keys'
            ? failure.keys.map((key) => [...tail, key])
            : [tail];
        return paths.map((tail) =>
          issue(
            'waiting-on-invalid-entry',
            ['waiting-on', index, ...tail],
            failure.message,
          ),
        );
      }),
    });
  }
  return result();
}
