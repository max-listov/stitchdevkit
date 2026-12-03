import { z } from 'zod';
import { isValidCalendarDate, parseStrictUtcInstant } from './calendar-date.ts';
import { splitFrontmatter } from './frontmatter.ts';

/**
 * The frontmatter of an epoch journal: the machine-readable half of a document
 * whose body is written for people.
 *
 * Only top-level scalar keys are read. Everything a journal keeps in the header
 * besides the epoch's reference point (`participants`, `related`) is a list and
 * belongs to the documentation contract, not to this one, so a hand-rolled
 * scanner is enough and this module stays free of a YAML dependency.
 */

/** What opened the epoch's boundary: a line in the sand, or a physical log wipe. */
export const EpochScopeSchema = z.enum(['logical-boundary', 'project-logs']);

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;
const EPOCH_ID = /^([a-z][a-z0-9-]*)\/(\d{4})-(\d{2})-(\d{2})$/;
/** Up to four digits of days, the same bound the host baseline keeps: a longer one overflows a date. */
const CADENCE = /^P([1-9]\d{0,3})D$/;

/** The written form each header field takes, shown beside every refusal. */
export const HEADER_FIELD_FORMS: Readonly<Record<string, string>> = {
  status: 'active | closed',
  epochId: '<subject>/<YYYY-MM-DD>, for example production/2026-09-24',
  startedAt: 'YYYY-MM-DDTHH:MM:SSZ',
  releaseSha: 'lowercase hex commit id, 7 to 40 characters',
  auditNotBefore: 'YYYY-MM-DDTHH:MM:SSZ',
  cadence: 'P<days>D, for example P5D',
  scope: EpochScopeSchema.options.join(' | '),
};

const Instant = z.string().superRefine((value, ctx) => {
  if (!INSTANT.test(value)) {
    ctx.addIssue({ code: 'custom', message: 'must match YYYY-MM-DDTHH:MM:SSZ' });
    return;
  }
  if (parseStrictUtcInstant(value) === undefined) {
    ctx.addIssue({ code: 'custom', message: 'is not a real date' });
  }
});
const EpochId = z.string().superRefine((value, ctx) => {
  const match = EPOCH_ID.exec(value);
  if (!match) {
    ctx.addIssue({ code: 'custom', message: 'must match <subject>/<YYYY-MM-DD>' });
    return;
  }
  if (!isValidCalendarDate(Number(match[2]), Number(match[3]), Number(match[4]))) {
    ctx.addIssue({ code: 'custom', message: 'is not a real calendar date' });
  }
});
const ReleaseSha = z.string().regex(/^[0-9a-f]{7,40}$/);

const ActiveHeaderSchema = z.object({
  status: z.literal('active'),
  epochId: EpochId,
  startedAt: Instant,
  releaseSha: ReleaseSha,
  auditNotBefore: Instant,
  cadence: z.string().regex(CADENCE),
  scope: EpochScopeSchema,
});

/**
 * A closed journal is history and keeps whatever header its time wrote; only the
 * identity and the start are required, because those are what later epochs and
 * the one-active-per-subject rule need.
 */
const ClosedHeaderSchema = z.object({
  status: z.literal('closed'),
  epochId: EpochId,
  startedAt: Instant,
  releaseSha: ReleaseSha.optional(),
  auditNotBefore: Instant.optional(),
  cadence: z.string().optional(),
  scope: z.string().optional(),
});

/** The two parts of an epoch id, `<subject>/<YYYY-MM-DD>`. */
export function splitEpochId(epochId: string): { subject: string; date: string } {
  const [subject = '', date = ''] = epochId.split('/');
  return { subject, date };
}

/** The name a journal file carries for its epoch: `<date>-<subject>.md`. */
export function epochJournalFileName(epochId: string): string {
  const { subject, date } = splitEpochId(epochId);
  return `${date}-${subject}.md`;
}

export const EpochHeaderSchema = z
  .discriminatedUnion('status', [ActiveHeaderSchema, ClosedHeaderSchema])
  .transform((header) => ({ ...header, subject: splitEpochId(header.epochId).subject }));
export type EpochHeader = z.infer<typeof EpochHeaderSchema>;
export type ActiveEpochHeader = Extract<EpochHeader, { status: 'active' }>;

/** The whole days of a `PnD` cadence. */
export function cadenceDays(cadence: string): number {
  const days = CADENCE.exec(cadence)?.[1];
  if (days === undefined) throw new Error(`cadence ${cadence} is not of the form PnD`);
  return Number(days);
}

export interface Frontmatter {
  fields: Record<string, string>;
  /** Keys written twice: a YAML reader keeps the last, which hides a stale copy. */
  duplicateKeys: string[];
  /** Index of the first line after the closing delimiter. */
  bodyStart: number;
  /** Raw YAML text between the `---` delimiters, preserving structured fields such as `participants`. */
  raw: string;
}

const FIELD_LINE = /^([A-Za-z][\w-]*):[ \t]*(.*)$/;
const QUOTED = /^(["'])(.*)\1$/;

/** Split a journal into its frontmatter and the line where the body starts. */
export function readFrontmatter(lines: readonly string[]): Frontmatter | null {
  const split = splitFrontmatter(lines.join('\n'));
  if (split.status !== 'present') return null;
  const fields: Record<string, string> = {};
  const duplicateKeys: string[] = [];
  for (const line of split.header.split('\n')) {
    const match = FIELD_LINE.exec(line);
    const key = match?.[1];
    if (key === undefined) continue;
    if (key in fields) duplicateKeys.push(key);
    const raw = (match?.[2] ?? '').trim();
    fields[key] = QUOTED.exec(raw)?.[2] ?? raw;
  }
  return { fields, duplicateKeys, bodyStart: split.end + 1, raw: split.header };
}
