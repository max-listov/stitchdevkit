import { z } from 'zod';
import { stampInstant, WRITTEN_TIMESTAMP } from './document-time.ts';

/*
 * Who has read a document, as data alone: no file is read here, so a program that writes the rows, or a
 * browser that shows them, takes the form from the place that checks it.
 */

/** The field of a document that says who has read it. A task has no such field. */
export const REVIEWS_FIELD = 'reviews';

const words = z.string().trim().min(1);

/**
 * One row of `reviews`. Rows are only added: taking a reading back is a row of its own with `undone`.
 * `revision` names the text that was read, so a reader sees whether the document changed since.
 */
export const DocumentReviewSchema = z.strictObject({
  by: words,
  at: z.string().refine((at) => WRITTEN_TIMESTAMP.test(at) && stampInstant(at) !== null),
  device: words,
  /** The first 16 characters of the sha256 of the text below the header, trimmed, with `\n` line ends. */
  revision: z.string().regex(/^[0-9a-f]{16}$/),
  note: words.optional(),
  undone: z.literal(true).optional(),
});
export type DocumentReview = z.infer<typeof DocumentReviewSchema>;

/** One thing a header says wrong about its readings. */
export const DocumentReviewFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  message: z.string().min(1),
});
export type DocumentReviewFinding = z.infer<typeof DocumentReviewFindingSchema>;
