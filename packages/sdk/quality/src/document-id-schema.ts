import { z } from 'zod';

/*
 * The one number of a document or a task, the same in every repository and for good. A file is renamed, moved
 * to another stage and handed to another project; its name says what it is about and not which one it is.
 *
 * Eight signs, a small letter first: `12345678` and `1e234567` are numbers in YAML. The last sign is counted
 * from the seven before it, so a number somebody made up is told from one DevKit gave. Browser-safe.
 */
export const DOCUMENT_ID_FIELD = 'id';
export const DOCUMENT_ID_LENGTH = 8;
const SIGNS = '0123456789abcdefghijklmnopqrstuvwxyz';
const SHAPE = /^[a-z][a-z0-9]{7}$/;

/** The last sign of the number that starts with these seven. */
export function documentIdCheckSign(start: string): string {
  let sum = 0;
  for (const sign of start) sum = (sum * 31 + SIGNS.indexOf(sign) + 1) % 1_679_609;
  return SIGNS.charAt(sum % SIGNS.length);
}

/** Why a value is no number of a document, or `null` for one that is. */
export function documentIdProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !SHAPE.test(value))
    return `id "${String(value)}" is not eight small letters and digits with a letter first`;
  if (documentIdCheckSign(value.slice(0, -1)) !== value.at(-1))
    return `id "${value}" was not given by DevKit: its last sign does not fit the others`;
  return null;
}

export const isDocumentId = (value: unknown): value is string =>
  documentIdProblem(value) === null;

export const DocumentIdSchema = z.string().refine(isDocumentId, {
  message: 'not a number DevKit gives a document',
});

/** A number that is written wrong, made up, or stands in two files. */
export const DocumentIdFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  id: z.string(),
  message: z.string().min(1),
});
export type DocumentIdFinding = z.infer<typeof DocumentIdFindingSchema>;

/** What `devkit doc id` gives, or would give. */
export const DocumentIdsReportSchema = z.strictObject({
  schema: z.literal('document-ids/v1'),
  /** Whether the files were written. */
  written: z.boolean(),
  given: z.array(z.strictObject({ file: z.string().min(1), id: DocumentIdSchema })),
  /** Why this repository gets none: it is no private working one, or it checks itself with a DevKit that refuses the field. `null` when it may. */
  refused: z.string().nullable(),
  /** A public or a client's repository: its documents never carry a number, so none is missing. */
  isForbidden: z.boolean(),
  /** Documents that have a number already. */
  known: z.number().int().nonnegative(),
  /** Closed tasks without one: they get it when they are named. */
  closed: z.number().int().nonnegative(),
  /** Files without a header, or with one that cannot be written to, each with the reason. */
  passedOver: z.array(z.strictObject({ file: z.string().min(1), reason: z.string() })),
  findings: z.array(DocumentIdFindingSchema),
});
export type DocumentIdsReport = z.infer<typeof DocumentIdsReportSchema>;
