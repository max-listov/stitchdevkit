import { z } from 'zod';
import { DOCUMENT_STATUS_NAMES } from './locales/document-status.ts';

/*
 * What a document outside the backlog is and how it stands, as data alone: no file is read here, so a
 * program that shows documents, a browser among them, takes the words from the place that checks them.
 */

/** The documents that say how they stand. A task says it by the stages of the backlog. */
export const DocumentTypeSchema = z.enum(['research', 'decision', 'architecture']);
export type DocumentType = z.infer<typeof DocumentTypeSchema>;

/** The folder of a documentation root each type lies in. */
export const DOCUMENT_TYPE_FOLDERS: Readonly<Record<DocumentType, string>> = {
  research: 'research',
  decision: 'decisions',
  architecture: 'architecture',
};

/**
 * How a research document stands: it waits for a decision, it is answered or decided, or it was overtaken.
 * One that is still being written has no status: a task holds the work, and the document comes with its answer.
 */
export const ResearchStatusSchema = z.enum(['waiting', 'completed', 'outdated']);
export type ResearchStatus = z.infer<typeof ResearchStatusSchema>;

/** How a decision stands: in force, replaced by the one `superseded-by` names, or no longer in force. */
export const DecisionStatusSchema = z.enum(['accepted', 'superseded', 'outdated']);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

/** How a description of the system stands. */
export const ArchitectureStatusSchema = z.enum(['active', 'outdated']);
export type ArchitectureStatus = z.infer<typeof ArchitectureStatusSchema>;

/** The words each type may say in `status`. */
export const DOCUMENT_STATUSES: {
  readonly research: readonly ResearchStatus[];
  readonly decision: readonly DecisionStatus[];
  readonly architecture: readonly ArchitectureStatus[];
} = {
  research: ResearchStatusSchema.options,
  decision: DecisionStatusSchema.options,
  architecture: ArchitectureStatusSchema.options,
};

/** The field of a replaced decision that names the one in its place. */
export const SUPERSEDED_BY_FIELD = 'superseded-by';

/** A document written or changed from here on has to say what it is; an earlier one is counted. */
export const DOCUMENT_STATUS_SINCE = '2026-12-30 00:00 +04:00';

/** A research written or changed from here on has to prove what its plan calls done (`research-plan.ts`). */
export const RESEARCH_PLAN_SINCE = '2026-12-30 05:00 +04:00';

/** What a finding about the plan of a research names in place of a field. */
export const PLAN_FIELD = 'plan';

/** The names of types and statuses in one language. */
export interface DocumentStatusNames {
  readonly types: Readonly<Record<DocumentType, string>>;
  readonly research: Readonly<Record<ResearchStatus, string>>;
  readonly decision: Readonly<Record<DecisionStatus, string>>;
  readonly architecture: Readonly<Record<ArchitectureStatus, string>>;
}

export type DocumentStatusLanguage = keyof typeof DOCUMENT_STATUS_NAMES;

/** What a person reads for a type. */
export function documentTypeName(
  type: DocumentType,
  language: DocumentStatusLanguage = 'en',
): string {
  return DOCUMENT_STATUS_NAMES[language].types[type];
}

/** What a person reads for a status, or `null` for a word this type does not have. */
export function documentStatusName(
  type: DocumentType,
  status: string,
  language: DocumentStatusLanguage = 'en',
): string | null {
  const names: Readonly<Record<string, string>> = DOCUMENT_STATUS_NAMES[language][type];
  return Object.hasOwn(names, status) ? (names[status] ?? null) : null;
}

/** One thing a header says wrong or does not say. */
export const DocumentStatusFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  field: z.enum(['type', 'status', SUPERSEDED_BY_FIELD, PLAN_FIELD]),
  message: z.string().min(1),
});
export type DocumentStatusFinding = z.infer<typeof DocumentStatusFindingSchema>;

/** `devkit doc status --json`. */
export const DocumentStatusReportSchema = z.strictObject({
  schema: z.literal('document-status/v1'),
  /** From when a document has to say what it is. */
  since: z.string().min(1),
  /** Every document whose header can be read, by path. */
  documents: z.array(
    z.strictObject({
      file: z.string().min(1),
      type: DocumentTypeSchema,
      status: z.string().min(1),
      title: z.string().nullable(),
    }),
  ),
  /** What documents written or changed since then say wrong: the check refuses these. */
  findings: z.array(DocumentStatusFindingSchema),
  /** The same of earlier documents: they are counted, and refuse nothing until they are changed. */
  earlier: z.array(DocumentStatusFindingSchema),
  /** Files without a header in a folder of their own: material of a document, not a document. */
  material: z.number().int().nonnegative(),
});
export type DocumentStatusReport = z.infer<typeof DocumentStatusReportSchema>;
