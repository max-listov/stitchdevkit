import { frontmatterHeader } from '../../src/frontmatter.ts';
import { duplicatedKeys } from './backlog-contract-header.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { readMarkdownTargets } from './document-media-files.ts';
import {
  type DocumentReviewFinding,
  DocumentReviewSchema,
  REVIEWS_FIELD,
} from './document-reviews-schema.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { resolveBacklogRoots } from './repository-layout.ts';
import {
  DEFAULT_BACKLOG_ROOTS,
  refusedHeaderFieldReason,
} from './repository-layout-schema.ts';

/** What each field of a row holds, in the words of a refusal. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  by: 'who read the document',
  at: 'a moment as YYYY-MM-DD HH:MM +HH:MM',
  device: 'the device it was read on',
  revision: '16 characters of 0-9 and a-f in quotes',
  note: 'text',
  undone: 'true, or is left out',
};
const FIELD_NAMES = Object.keys(DocumentReviewSchema.shape).join(', ');

type Problem = Omit<DocumentReviewFinding, 'file'>;

const isRow = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface RowProblem {
  /** The field it is about, or `null` when it is about the row. */
  readonly field: string | null;
  readonly message: string;
}

/** What one row says wrong. */
function rowProblems(row: unknown): RowProblem[] {
  if (!isRow(row)) return [{ field: null, message: `is no row of ${FIELD_NAMES}` }];
  const read = DocumentReviewSchema.safeParse(row);
  if (read.success) return [];
  return read.error.issues.flatMap((issue): RowProblem[] => {
    if (issue.code === 'unrecognized_keys')
      return issue.keys.map((field) => ({
        field,
        message: `has an unknown field "${field}": a row has ${FIELD_NAMES}`,
      }));
    const field = String(issue.path[0]);
    return Object.hasOwn(row, field)
      ? [{ field, message: `${field} has to be ${FIELD_WORDS[field]}` }]
      : [{ field: null, message: `has no ${field}: write ${FIELD_WORDS[field]}` }];
  });
}

/** The lines each row of a block list takes, as indexes into the header; empty for a list on one line. */
function rowLines(header: readonly string[], at: number): number[][] {
  const rows: number[][] = [];
  let indent: number | null = null;
  for (let index = at + 1; index < header.length; index += 1) {
    const line = header[index] ?? '';
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (!/^(?:\s|-\s)/.test(line)) break;
    const depth = line.search(/\S/);
    if (/^\s*-(?:\s|$)/.test(line) && (indent === null || depth === indent)) {
      indent = depth;
      rows.push([index]);
    } else rows.at(-1)?.push(index);
  }
  return rows;
}

/** What the header of one document says wrong about its readings. */
function reviewProblems(text: string): Problem[] {
  const frontmatter = frontmatterHeader(text);
  if (frontmatter === null) return [];
  const header = frontmatter.split('\n');
  const at = header.findIndex((line) => /^reviews\s*:/.test(line));
  if (at === -1) return [];
  /* The header starts on the second line of the file. */
  const line = at + 2;
  if (duplicatedKeys(frontmatter).includes(REVIEWS_FIELD))
    return [
      {
        line,
        message: 'is written more than once, and only the last list would be read',
      },
    ];
  let value: unknown;
  try {
    const parsed: unknown = Bun.YAML.parse(frontmatter);
    value = isRow(parsed) ? parsed[REVIEWS_FIELD] : undefined;
  } catch {
    // tolerates: a header that is not YAML; `inspectDocumentHeaders` refuses it, once and with its line.
    return [];
  }
  if (!Array.isArray(value) || value.length === 0)
    return [{ line, message: 'has to be a list of rows, or is left out' }];
  const places = rowLines(header, at);
  return value.flatMap((row, index) => {
    const lines = places[index] ?? [];
    return rowProblems(row).map(({ field, message }) => {
      const own = lines.find(
        (place) => /^\s*(?:-\s+)?([^\s:]+)\s*:/.exec(header[place] ?? '')?.[1] === field,
      );
      return {
        line: (own ?? lines[0] ?? at) + 2,
        message: `row ${index + 1} ${message}`,
      };
    });
  });
}

/** The documents whose `reviews` cannot be read as they are written, and the tasks that have the field. */
export async function inspectDocumentReviews(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<DocumentReviewFinding[]> {
  const passport = await readPassportForCatalog(input.root);
  const { roots } = await resolveBacklogRoots(
    input.root,
    passport === null ? DEFAULT_BACKLOG_ROOTS : declaredLayout(passport).backlogRoots,
  );
  return (await readMarkdownTargets(input)).flatMap(({ file, content }) => {
    const { kind } = backlogFileLocation(file, roots);
    if (kind === 'outside' || kind === 'document')
      return reviewProblems(content).map((problem) => ({ file, ...problem }));
    const at =
      frontmatterHeader(content)
        ?.split('\n')
        .findIndex((line) => /^reviews\s*:/.test(line)) ?? -1;
    if (at === -1) return [];
    const message = `is refused in a task: it ${refusedHeaderFieldReason(REVIEWS_FIELD)}`;
    return [{ file, line: at + 2, message }];
  });
}

export const formatDocumentReviewFinding = (finding: DocumentReviewFinding): string =>
  `${finding.file}:${finding.line} ${REVIEWS_FIELD} — ${finding.message}`;
