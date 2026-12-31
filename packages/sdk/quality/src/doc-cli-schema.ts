import { z } from 'zod';
import { MachineDocumentIdsSchema } from './doc-id-cli.ts';
import { DocumentOrderReportSchema } from './doc-order-cli.ts';
import { DocumentHeaderFindingSchema } from './document-header-schema.ts';
import {
  DocumentIdFindingSchema,
  DocumentIdsReportSchema,
} from './document-id-schema.ts';
import { DocumentReviewFindingSchema } from './document-reviews-schema.ts';
import {
  DocumentStatusFindingSchema,
  DocumentStatusReportSchema,
} from './document-status-schema.ts';
import { WorkFileFindingSchema } from './work-file-check.ts';

const LinkFindingSchema = z.strictObject({
  file: z.string(),
  line: z.number().int().positive(),
  target: z.string(),
  message: z.string(),
});

export const DevkitDocCheckOutputSchema = z.strictObject({
  schema: z.literal('document-check/v1'),
  checkedFiles: z.number().int().nonnegative(),
  blocks: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      lang: z.string(),
      message: z.string(),
    }),
  ),
  media: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      src: z.string(),
      message: z.string(),
    }),
  ),
  links: z.array(LinkFindingSchema),
  /** Links to documents of repositories this machine does not have: they may be right. */
  linksNotChecked: z.array(LinkFindingSchema),
  /** Documents and tasks whose header is not YAML, or whose fields are out of order. */
  headers: z.array(DocumentHeaderFindingSchema),
  /** Numbers that are written wrong, made up, or stand in two of the files. */
  ids: z.array(DocumentIdFindingSchema),
  /** What is wrong in the headers of works. A `warning` is not counted in `findingsCount`. */
  works: z.array(WorkFileFindingSchema),
  /** Live tasks without a section their repository requires. */
  sections: z.array(
    z.strictObject({
      file: z.string(),
      line: z.number().int().positive(),
      section: z.string(),
      message: z.string(),
    }),
  ),
  /** Research, decisions and architecture changed since the rule that do not say what they are or how they stand. */
  statuses: z.array(DocumentStatusFindingSchema),
  /** Rows of `reviews` that cannot be read as they are written, and tasks that have the field. */
  reviews: z.array(DocumentReviewFindingSchema),
  /** Live numbers whose names nobody knows, and why the names were not checked when they were not. */
  liveNumbers: z.strictObject({
    count: z.number().int().nonnegative(),
    unknown: z.array(
      z.strictObject({
        file: z.string(),
        line: z.number().int().positive(),
        name: z.string(),
        message: z.string(),
      }),
    ),
    notChecked: z.string().nullable(),
  }),
  findingsCount: z.number().int().nonnegative(),
});

export const DevkitDocAttachOutputSchema = z.strictObject({
  schema: z.literal('document-attach/v1'),
  doc: z.string(),
  dir: z.string(),
  attached: z.array(
    z.strictObject({
      file: z.string(),
      path: z.string(),
      markdown: z.string(),
      reused: z.boolean(),
    }),
  ),
  markdown: z.string(),
});

/** Combined structured output schema for `devkit doc --json`. */
export const DevkitDocOutputSchema = z.union([
  DevkitDocCheckOutputSchema,
  DevkitDocAttachOutputSchema,
  DocumentStatusReportSchema,
  DocumentIdsReportSchema,
  MachineDocumentIdsSchema,
  DocumentOrderReportSchema,
]);
