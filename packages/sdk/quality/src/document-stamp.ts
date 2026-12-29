import { z } from 'zod';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { documentPassportAt, type GoverningPassport } from './document-passport.ts';
import { placeField } from './document-stamp-journal.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
  type StampZone,
} from './document-stamp-zone.ts';
import { zoneOffset } from './document-time.ts';
import { rewriteDocument } from './document-transaction.ts';
import { type KeptLiveNumbers, withLiveNumbersKept } from './live-numbers.ts';
import { declaredLayout } from './passport-content.ts';
import { DEFAULT_FIELD_ORDER } from './repository-layout-schema.ts';

/**
 * Stamp a document's time fields, with one program reading the clock and writing
 * it so no hand types a number.
 *
 * It ships here rather than as a script in each repository because it already was
 * a script in each repository: three copies of the same eighty lines across the
 * fleet, which is the defect this suite exists to refuse — copies do not disagree
 * about their names, they disagree about their behaviour, and a stamp that rounds
 * differently in one repository is a corpus with two shapes and no way to see it.
 *
 * The tool exists at all because the rule did not work. The global rule against
 * inventing a timestamp is written in its strongest form, names the scripted-edit
 * case literally, and was still broken four times in one session — 07:22 for
 * 07:21, 10:04 for 10:02, 10:22 for 10:17, and one more. Every miss was a minute
 * or five: too small to catch by eye, and produced the same way each time — a
 * field edited by a script, with no clock in front of the writer, and a hand
 * filling in "about now" from the last time it saw one.
 */

/** The fields this tool will write, and nothing else in a frontmatter. */
export const StampableFieldSchema = z.enum(['updated', 'completed', 'created']);
export type StampableField = z.infer<typeof StampableFieldSchema>;

/**
 * The fields a caller named, or a refusal that names the one this tool does not write.
 *
 * The type stops a typed caller; a command line and a script hand over strings. A misspelt name
 * written as given leaves a line no reader looks for and the intended field absent, which reads
 * as a document that was never stamped.
 */
function stampableFields(fields: readonly string[]): StampableField[] {
  const known: StampableField[] = [];
  const unknown: string[] = [];
  for (const field of fields) {
    const parsed = StampableFieldSchema.safeParse(field);
    if (parsed.success) known.push(parsed.data);
    else unknown.push(field);
  }
  if (unknown.length > 0)
    throw new Error(
      `document-stamp-field-unknown: ${unknown.join(', ')}. This tool stamps ${StampableFieldSchema.options.join(', ')}, and nothing was written.`,
    );
  return known;
}

/**
 * The clock, formatted the one way the corpus is written.
 *
 * The zone is the one the document's declarations name (`resolveDocumentStampZone`),
 * and the offset is read from the same instant in that zone rather than written
 * beside it, so a zone with summer time gives each stamp the offset of its own
 * moment. `+07:00` and not `+0700`, because a corpus with one stamp in the other
 * shape is a corpus with two shapes — which is exactly how it was once broken.
 */
export function documentStamp(at: Date, zone: string): string {
  /*
   * A zone this runtime cannot read is refused by the same name as a zone that
   * gives no numeric offset, because a caller has one question — can this zone
   * produce a stamp — and two different errors for one answer send the reader
   * looking for two different causes.
   */
  const read = zoneOffset(zone, at);
  if ('problem' in read)
    throw new Error(
      `document-stamp-zone-unreadable: ${read.problem}, and a stamp without a place states a time that is true in no place.`,
    );
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const field = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  const hour = field('hour') === '24' ? '00' : field('hour');
  return `${field('year')}-${field('month')}-${field('day')} ${hour}:${field('minute')} ${read.offset}`;
}

/**
 * Rewrite the named fields of one document's frontmatter, and nothing else in it.
 *
 * Pure, and separated from the file for one reason: the failure this tool is
 * supposed to remove is a wrong *number*, so the part that decides what the
 * document ends up saying has to be provable without a clock and without a disk.
 *
 * Only the frontmatter is touched. The same string in the body is prose — usually
 * a quotation of an earlier stamp — and rewriting it would change what a document
 * says about the past in order to record the present.
 */
export function stampFrontmatter(input: {
  source: string;
  fields: readonly StampableField[];
  stamp: string;
  /**
   * The order this repository declares its header in, when it declares one.
   *
   * Needed because a missing field has to be *placed*, and the only honest place
   * is the one the repository's own checker expects. Appended before the closing
   * marker it was always last, so closing a task with this tool earned a
   * `field-order` finding from the same release: measured at a consumer, ten of
   * eleven findings were headers this tool had just written.
   */
  fieldOrder?: readonly string[];
}): string {
  const fields = stampableFields(input.fields);
  const split = splitFrontmatter(input.source);
  if (split.status === 'absent' || (split.status === 'present' && split.crlf))
    throw new Error(
      'document-has-no-frontmatter: there is no header to stamp, so the time would land in the prose',
    );
  if (split.status === 'unclosed') throw new Error('document-frontmatter-unclosed');
  const lines = [...split.lines];
  const { end } = split;
  const keys = lines
    .slice(1, end)
    .map((line) => /^([A-Za-z][\w-]*):/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
  const repeated = [...new Set(keys.filter((key, at) => keys.indexOf(key) !== at))];
  /*
   * A repeated key is refused rather than half-edited. YAML takes the last one,
   * so a document carrying `updated` twice answers with whichever came second
   * while the other line sits invisibly above it — and a tool that edited one of
   * the two would make that invisible state permanent instead of naming it.
   */
  if (repeated.length > 0)
    throw new Error(
      `document-frontmatter-repeats-key: ${repeated.join(', ')}. ` +
        'YAML takes the last one, so the document answers with whichever came second — fix it by hand.',
    );
  const next = [...lines];
  let close = end;
  for (const field of fields) {
    const at = next.findIndex(
      (line, index) => index >= 1 && index < close && line.startsWith(`${field}:`),
    );
    if (at !== -1) {
      /* An existing field is rewritten where it stands: the order is not this
       * tool's to change, only the number is. */
      next[at] = `${field}: ${input.stamp}`;
      continue;
    }
    const insertAt = placeField({
      header: next.slice(1, close),
      field,
      order: input.fieldOrder ?? DEFAULT_FIELD_ORDER,
    });
    next.splice(insertAt + 1, 0, `${field}: ${input.stamp}`);
    close += 1;
  }
  return next.join('\n');
}

/**
 * Stamp one document on disk, preserving what the file already is.
 *
 * The path is resolved first, because a rename over a symlink replaces the link
 * with an ordinary file and the document the reader opens would keep the old
 * bytes. The mode is carried across for the same reason every atomic write in
 * this suite carries it: a fresh temporary file is 0600 and the document was not.
 */
export async function stampDocument(input: {
  file: string;
  /** Cancels a queued write; an admitted transaction finishes atomically. */
  signal?: AbortSignal;
  fields?: readonly StampableField[];
  now?: Date;
  /** Where the owner file is found when the document's passport declares no zone; `null` offers none. */
  environment: StampEnvironment;
  /** Supplied by a caller that already holds it; otherwise read from the document's repository. */
  fieldOrder?: readonly string[];
}): Promise<{
  file: string;
  fields: StampableField[];
  stamp: string;
  zone: StampZone;
  /** What closing did with the live numbers of the document; `null` when it has none or is not closed. */
  numbers: KeptLiveNumbers | null;
}> {
  /* Before the document is opened: a refused name leaves the file as it was. */
  const fields = stampableFields(input.fields ?? ['updated']);
  return rewriteDocument(input, async ({ real, source }) => {
    const governing = await documentPassportAt(real);
    const zone = await resolveDocumentStampZone({
      file: real,
      governing,
      environment: input.environment,
    });
    const stamp = documentStamp(input.now ?? new Date(), zone.zone);
    const fieldOrder = input.fieldOrder ?? headerOrderOf(governing);
    const stamped = stampFrontmatter({ source, fields, stamp, fieldOrder });
    const { source: worded, kept: numbers } = fields.includes('completed')
      ? await withLiveNumbersKept(stamped, input.environment)
      : { source: stamped, kept: null };
    return {
      source: worded,
      result: { file: input.file, fields, stamp, zone, numbers },
    };
  });
}

/**
 * The header order the document's own repository declares, or the suite's.
 *
 * Found by walking up from the document rather than from the working directory:
 * this tool is called with paths, often from a sibling checkout, and reading the
 * caller's declaration would place a field by somebody else's convention.
 *
 * An absent declaration means the suite order — a repository that has declared
 * nothing still has one, and it is the one its checker uses. An unreadable one is
 * refused rather than defaulted: silently answering with the suite order would
 * write a header in the wrong place for exactly the repository that took the
 * trouble to say where fields go.
 */
export async function declaredHeaderOrder(from: string): Promise<string[]> {
  return headerOrderOf(await documentPassportAt(from));
}

/** The header order of a passport a writer has already read for its document. */
export function headerOrderOf(governing: GoverningPassport): string[] {
  return governing === null
    ? [...DEFAULT_FIELD_ORDER]
    : declaredLayout(governing.passport).fieldOrder;
}
