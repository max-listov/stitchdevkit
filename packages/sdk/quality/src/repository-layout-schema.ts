import { z } from 'zod';
import { DOCUMENT_ID_FIELD } from './document-id-schema.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';
import { isReplacedTaskField } from './task-header-fields.ts';

/*
 * The declared layout as shape alone, with nothing that touches a filesystem.
 *
 * Split out because a consumer builds these schemas for a browser: the module
 * that resolves a root has to walk directories, so importing it dragged
 * `node:fs/promises` into a bundle that cannot have it, and the consumer carried
 * the blocks as unchecked JSON with a type taken by `import type`. The research
 * header already had this border and the declaration did not.
 *
 * The resolution lives next door in `repository-layout`, which reads this. One
 * home per name: the schemas are not re-exported from there, because two paths to
 * one binding is the second name this suite refuses everywhere else.
 */

export const DEFAULT_DOCUMENTATION_ROOTS: readonly string[] = ['docs'];
export const DEFAULT_BACKLOG_ROOTS: readonly string[] = ['docs/backlog'];
export const DEFAULT_REFERENCE_FIELDS: readonly string[] = ['related', 'depends-on'];

/**
 * The header a task carries, in the order it is read; a repository only adds
 * its own fields after it.
 *
 * Without a default this rule checked nothing anywhere: a repository either
 * wrote the whole convention by hand or got silence, and silence here is the
 * shape the superseded declaration files were refused for — a green run over
 * requirements that simply do not exist. So the convention ships, and a
 * repository writes only what it adds.
 *
 * The order is measured rather than preferred. Across two and a half thousand
 * tasks in one fleet these are the fields that occur; the ones that open the
 * header are the ones a reader looks for first, and the rest are grouped by
 * what they answer: references, then the conveyor, then labels, then who asked,
 * then what is being waited for, then the ids a handoff mechanism issues.
 *
 * `title` and `description` are what a list of tasks shows. The fields that said a part of the
 * description beside it have no place here (`task-header-fields.ts`).
 *
 * `reviews` is absent because only a document outside the backlog has it.
 *
 * Two measured fields are deliberately absent, and their absence is the check.
 * `type` repeats the directory a task sits in — two thousand and fourteen tasks
 * carried it, read by nothing. `responsible` is refused fleet-wide because one
 * line cannot hold both the author and whoever leads now; twenty-five survived
 * exactly because nothing looked at the shape of a header.
 *
 * What earns a place here is occurrence in records that can still be written,
 * not occurrence. A field that only one or two repositories ever wrote, such as
 * a `target`, is a local habit, and promoting it would
 * make the shared shape the union of every local habit. Most such fields sit
 * only in `done/`, where an undeclared field is named rather than refused
 * (`backlog-file-header.ts`), so history keeps its words without a repository
 * widening anything.
 *
 * `id` stands first: it is the one field that never changes, and DevKit alone writes it
 * (`document-id.ts`).
 *
 * `requirements` is here because this package reads it: the requirements trace
 * joins a task to the requirements it claims by that field.
 *
 * `voices` passes that bar. It names the voice recordings a task came from, a
 * fleet-wide rule tells every task written from a recording to carry it, and
 * it stands in open tasks of several repositories. It answers the question
 * `origin` answers — where the task came from — so it closes that group.
 *
 * `workItemId` and `handoffId` are the numbers a task had before `id`. Nothing
 * reads or writes them; they keep a place because closed tasks still carry them.
 *
 * A repository that genuinely writes a field of its own adds it after this
 * order with `rules.headerFields`, one entry and one reason per field. It
 * neither repeats this list nor reorders it: a copied list is a second source
 * of the order, and every copy measured had drifted from this one.
 */
export const DEFAULT_FIELD_ORDER: readonly string[] = [
  'title',
  'description',
  'status',
  'created',
  'updated',
  'completed',
  'requested-by',
  'participants',
  'related',
  'depends-on',
  'release-requirements',
  'requirements',
  'footprint',
  'pipeline',
  'order',
  'category',
  'tags',
  'priority',
  'implementation-repository',
  'owner',
  'waiting-on',
  'checked-by',
  'defrost',
  'workItemId',
  'handoffId',
  'origin',
  'voices',
  'id',
];

/**
 * Header fields refused fleet-wide, each with the reason a refusal names.
 *
 * They are absent from `DEFAULT_FIELD_ORDER` on purpose, and a repository may
 * not bring them back through `rules.headerFields`: the absence is the check.
 */
export const REFUSED_HEADER_FIELDS: Readonly<Record<string, string>> = {
  type: 'repeats the directory a task sits in and is read by nothing',
  responsible:
    'fuses the author with whoever leads now; the append-only participants journal holds both',
  reviews: 'says who has read a document, and a task is not read but done',
};

/** Why a header field is refused everywhere, or `undefined` for any other name — `constructor` included. */
export function refusedHeaderFieldReason(field: string): string | undefined {
  return Object.hasOwn(REFUSED_HEADER_FIELDS, field)
    ? REFUSED_HEADER_FIELDS[field]
    : undefined;
}

/**
 * A backlog root, named directly or by the shape a fractal layout repeats.
 *
 * A star stands for one whole path segment and never for part of one, and the
 * rule has to live in this one schema rather than beside a plain-path
 * alternative. As a union it did not hold: a star is an ordinary character to
 * a path, so a root whose segment reads `pro` followed by a star satisfied the
 * plain member, skipped expansion entirely and travelled on as a literal
 * directory name. The run then went red one lane later with `no-tasks-found`
 * naming a directory that has never existed — a true refusal about the wrong
 * thing, which costs the reader more than silence would.
 */
export const RepositoryRootPatternSchema = z
  .string()
  .min(1)
  .max(512)
  .superRefine((value, context) => {
    const segments = value.split('/');
    const partial = segments.find((segment) => segment !== '*' && segment.includes('*'));
    if (partial !== undefined) {
      context.addIssue({
        code: 'custom',
        message: `${partial} uses * inside a path segment; * stands for one whole segment, as in data/projects/*/docs/backlog`,
      });
      return;
    }
    if (
      segments.some(
        (segment) =>
          segment !== '*' && !RepositoryRelativePathSchema.safeParse(segment).success,
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Expected a normalized repository-relative path',
      });
    }
  });

export const DeclaredDocumentationRootsSchema = z.union([
  z.array(RepositoryRootPatternSchema).max(32),
  z.strictObject({
    values: z.array(RepositoryRootPatternSchema).max(32),
    reason: z.string().min(1),
  }),
]);

export const DeclaredBacklogRootsSchema = z.union([
  z.array(RepositoryRootPatternSchema).max(32),
  z.strictObject({
    values: z.array(RepositoryRootPatternSchema).max(32),
    reason: z.string().min(1),
  }),
]);

const HeaderFieldNameSchema = z.string().regex(/^[A-Za-z][\w-]*$/);

/**
 * The fields a repository adds after the suite order and above the number, each with its own reason.
 *
 * Additive on purpose: the order belongs to the suite, so a repository can
 * neither drop a field of it nor move one, and adding a field costs one entry
 * rather than a copy of the whole list. The reason is per field because fields
 * arrive and leave one at a time, and one paragraph explaining three fields is
 * a paragraph nobody updates when one of them goes.
 */
export const DeclaredHeaderFieldsSchema = z
  .array(z.strictObject({ field: HeaderFieldNameSchema, reason: z.string().min(1) }))
  .min(1)
  .max(32)
  .superRefine((entries, context) => {
    const first = new Map<string, number>();
    entries.forEach(({ field }, index) => {
      const refused = refusedHeaderFieldReason(field);
      if (refused !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [index, 'field'],
          message: `${field} is refused in every task header: it ${refused}`,
        });
      } else if (DEFAULT_FIELD_ORDER.includes(field)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'field'],
          message: `${field} is already in the suite order; remove the entry, or let \`devkit quality backlog --write\` remove it`,
        });
      } else if (isReplacedTaskField(field)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'field'],
          message: `${field} is a field of closed tasks only: an open one says it in description. Remove the entry, or let \`devkit quality backlog --write\` remove it`,
        });
      }
      const earlier = first.get(field);
      if (earlier === undefined) {
        first.set(field, index);
        return;
      }
      context.addIssue({
        code: 'custom',
        path: [index, 'field'],
        message: `${field} is declared at entries ${earlier} and ${index}; declare a field once`,
      });
    });
  });
export type DeclaredHeaderFields = z.infer<typeof DeclaredHeaderFieldsSchema>;

/**
 * The header order a repository reads: the suite order, its own fields, and the number of the document on the
 * last line. The one place it is assembled.
 *
 * A declared field the suite order already holds, or a repeated one, adds nothing: a catalog reads
 * declarations written for an older suite order, and the order it derives keeps each field once.
 */
export function headerOrder(
  declared: readonly { readonly field: string }[] | undefined,
): string[] {
  const order = DEFAULT_FIELD_ORDER.filter((field) => field !== DOCUMENT_ID_FIELD);
  for (const { field } of declared ?? [])
    if (field !== DOCUMENT_ID_FIELD && !order.includes(field)) order.push(field);
  return [...order, DOCUMENT_ID_FIELD];
}

/** Both shapes the whole order was written in, read only to word the migration; a name that is not a string is left out. */
const RetiredFieldOrderSchema = z.union([
  z
    .array(z.unknown())
    .transform((items) => items.filter((item) => typeof item === 'string')),
  z.looseObject({
    values: z
      .array(z.unknown())
      .transform((items) => items.filter((item) => typeof item === 'string')),
  }),
]);

function retiredFieldOrderValues(written: unknown): string[] | null {
  const listed = RetiredFieldOrderSchema.safeParse(written);
  if (!listed.success) return null;
  return [...new Set(Array.isArray(listed.data) ? listed.data : listed.data.values)];
}

/**
 * The fields of a retired whole order that need an entry of their own in `rules.headerFields`:
 * not the suite's, not a reference field, not already entered, not refused everywhere. Empty
 * when deleting the key is the whole migration, which is what an update may do by itself.
 */
export function retiredFieldOrderOwnFields(
  written: unknown,
  context: { referenceFields?: readonly string[]; headerFields?: readonly string[] } = {},
): string[] {
  const referenceFields = context.referenceFields ?? DEFAULT_REFERENCE_FIELDS;
  const declared = context.headerFields ?? [];
  return (retiredFieldOrderValues(written) ?? []).filter(
    (field) =>
      !DEFAULT_FIELD_ORDER.includes(field) &&
      !referenceFields.includes(field) &&
      !declared.includes(field) &&
      refusedHeaderFieldReason(field) === undefined,
  );
}

/**
 * What a passport that still declares the whole order is told to do instead.
 *
 * Computed from the list it sent, so the reader sees its own diff — which
 * fields to carry into `headerFields`, which suite fields come back once the
 * key goes — rather than a bare "key removed".
 */
export function retiredFieldOrderMessage(
  written: unknown,
  context: { referenceFields?: readonly string[]; headerFields?: readonly string[] } = {},
): string {
  const removed =
    'is removed: the header order is the suite order, and a repository adds its own fields after it with rules.headerFields, [{ "field", "reason" }] per field';
  const values = retiredFieldOrderValues(written);
  if (values === null)
    return `${removed}; this value is not a list of field names, so delete the key`;
  const own = retiredFieldOrderOwnFields(written, context);
  const refused = values.filter((field) => refusedHeaderFieldReason(field) !== undefined);
  const returning = DEFAULT_FIELD_ORDER.filter((field) => !values.includes(field));
  const shared = values.filter((field) => DEFAULT_FIELD_ORDER.includes(field));
  const suite = DEFAULT_FIELD_ORDER.filter((field) => shared.includes(field));
  const reordered = shared.some((field, index) => field !== suite[index]);
  return [
    removed,
    own.length > 0
      ? `move ${own.join(', ')} into rules.headerFields, each with its reason, unless it lives only in done/, where an undeclared field is named rather than refused`
      : 'nothing here needs an entry of its own, so delete the key',
    ...(refused.length > 0
      ? [`drop ${refused.join(', ')}: refused in every task header`]
      : []),
    ...(returning.length > 0
      ? [
          `${returning.join(', ')} ${returning.length === 1 ? 'is' : 'are'} back in the order once the key goes`,
        ]
      : []),
    `${reordered ? 'the listed order differs from the suite order; ' : ''}run \`devkit quality backlog --write\` on the open stages to rearrange headers`,
  ].join('; ');
}

export const DeclaredReferenceFieldsSchema = z.union([
  z.array(z.string().regex(/^[A-Za-z][\w-]*$/)).min(1),
  z.strictObject({
    values: z.array(z.string().regex(/^[A-Za-z][\w-]*$/)).min(1),
    reason: z.string().min(1),
  }),
]);

export type DeclaredDocumentationRoots = z.infer<typeof DeclaredDocumentationRootsSchema>;
export type DeclaredBacklogRoots = z.infer<typeof DeclaredBacklogRootsSchema>;
export type DeclaredReferenceFields = z.infer<typeof DeclaredReferenceFieldsSchema>;

export function documentationRootValues(value: DeclaredDocumentationRoots): string[] {
  return Array.isArray(value) ? [...value] : [...value.values];
}

export function backlogRootValues(value: DeclaredBacklogRoots): string[] {
  return Array.isArray(value) ? [...value] : [...value.values];
}

export function referenceFieldValues(value: DeclaredReferenceFields): string[] {
  return Array.isArray(value) ? [...value] : [...value.values];
}

export function isUnexplainedDefault(
  value: DeclaredDocumentationRoots | DeclaredBacklogRoots | DeclaredReferenceFields,
  expected: readonly string[],
): boolean {
  if (!Array.isArray(value)) return false;
  return (
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
  );
}
