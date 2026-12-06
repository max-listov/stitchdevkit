import { z } from 'zod';

/** A journal position: `v1-` and a twenty-digit sequence. A contract may name it without reading a journal. */
export const OBSERVATION_JOURNAL_CURSOR_WIDTH = 20;
export const OBSERVATION_JOURNAL_CURSOR_PATTERN = /^v1-([0-9]{20})$/;
export const ObservationJournalCursorSchema = z
  .string()
  .regex(OBSERVATION_JOURNAL_CURSOR_PATTERN);
export type ObservationJournalCursor = z.infer<typeof ObservationJournalCursorSchema>;
