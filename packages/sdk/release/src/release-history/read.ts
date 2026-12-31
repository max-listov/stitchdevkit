import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  isOneReleaseQuestion,
  type NodeRelease,
  type NodeReleaseHistoryPageWriter,
  type NodeReleaseHistoryReadInput,
  NodeReleaseHistoryReadInputSchema,
  type NodeReleaseSummaryWriter,
  RELEASE_HISTORY_PAGE_SCHEMA_ID,
} from './contract.ts';
import type { ReleaseFailureNote } from './failure-note-contract.ts';
import {
  keepsFailureNotes,
  parseStoredNote,
  parseStoredRelease,
  readReleaseHistory,
  releaseHistoryRootOf,
  releaseHistoryState,
  releasesHere,
  sortableInstant,
} from './store.ts';

/** Where a page of the list ended: the start of its last release and its row. */
const CursorSchema = z.tuple([UtcInstantSchema, z.int().positive()]);
/** The history a mark was given by, and the last change it had seen. */
const MarkSchema = z.tuple([z.string(), z.int().min(0)]);

const written = (prefix: string, value: unknown): string =>
  `${prefix}_${Buffer.from(JSON.stringify(value)).toString('base64url')}`;

function placeOf<T>(schema: z.ZodType<T>, text: string): T {
  try {
    const encoded = text.slice(text.indexOf('_') + 1);
    return schema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString()));
  } catch (cause) {
    throw new CodedError(
      'release-history-cursor-invalid',
      'release-history-cursor-invalid: the cursor or the mark is not one a history gave',
      { cause },
    );
  }
}

interface Condition {
  readonly where: readonly string[];
  readonly values: readonly SQLQueryBindings[];
}
type Question = z.output<typeof NodeReleaseHistoryReadInputSchema>;
/** Where the reader stands: behind a release of the list, or behind a change. */
interface Place {
  readonly cursor: z.infer<typeof CursorSchema> | null;
  /** `null` for a list. */
  readonly seen: z.infer<typeof MarkSchema> | 'nothing' | null;
}

const placeIn = ({ cursor, after }: Question): Place => ({
  cursor: cursor === undefined ? null : placeOf(CursorSchema, cursor),
  seen:
    after === undefined ? null : after === null ? 'nothing' : placeOf(MarkSchema, after),
});

function conditionOf(question: Question, withCopies: string): Condition {
  const { id, project, kind, outcomes, version, since, until, node } = question;
  const where: string[] = [];
  const values: SQLQueryBindings[] = [];
  const add = (text: string, ...bound: SQLQueryBindings[]): void => {
    where.push(text);
    values.push(...bound);
  };
  if (id !== undefined) add('id = ?', id);
  if (node !== undefined) add('node = ?', node);
  else if (id === undefined && question.allNodes !== true)
    where.push(question.copies === true ? withCopies : "node = ''");
  if (project !== undefined) add('project = ?', project);
  if (kind !== undefined) add('kind = ?', kind);
  if (version !== undefined) add('version = ?', version);
  if (outcomes !== undefined)
    add(`outcome IN (${outcomes.map(() => '?').join(', ')})`, ...outcomes);
  if (since !== undefined) add('started >= ?', sortableInstant(since));
  if (until !== undefined) add('started < ?', sortableInstant(until));
  return { where, values };
}

const narrowed = (
  condition: Condition,
  where: string,
  ...values: SQLQueryBindings[]
): Condition => ({
  where: [...condition.where, where],
  values: [...condition.values, ...values],
});

const whereOf = ({ where }: Condition): string =>
  where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;

function summaryOf(release: NodeRelease, texts: boolean): NodeReleaseSummaryWriter {
  const { purpose, contents, workItems, commits, ...common } = release;
  return {
    ...common,
    summary: contents.find((content) => content.summary !== null)?.summary ?? purpose,
    ...(texts
      ? { purpose, contents, workItems, ...(commits === undefined ? {} : { commits }) }
      : {}),
  };
}

const PlaceRowSchema = z.object({
  number: z.int(),
  started: UtcInstantSchema,
  changed: z.int(),
});
const TotalSchema = z.object({
  total: z.int(),
  oldest: UtcInstantSchema.nullable(),
});

/** Where this machine keeps the history of its releases. */
export const releaseHistoryRoot = (): string =>
  releaseHistoryRootOf(hostAppsPlatformPaths({}).observationStateRoot);

/** What of a page fits into `maxBytes`, and one at least: a page never stands still. */
function fitting<T>(items: readonly T[], maxBytes: number): T[] {
  let bytes = 0;
  const over = items.findIndex((item) => {
    bytes += Buffer.byteLength(JSON.stringify(item));
    return bytes > maxBytes;
  });
  return items.slice(0, over === -1 ? items.length : Math.max(1, over));
}

/** The notes that stand, of the releases of one page. */
const notesOf = (
  database: Database,
  releases: readonly NodeReleaseSummaryWriter[],
): ReleaseFailureNote[] =>
  database
    .query(
      'SELECT note FROM failure_notes WHERE release IN (SELECT value FROM json_each(?)) ORDER BY changed',
    )
    .all(JSON.stringify(releases.map(({ id }) => id)))
    .map(parseStoredNote)
    .filter(({ withdrawn }) => withdrawn === null);

const NoteChangeSchema = z.object({ changed: z.int(), note: z.string() });

/**
 * The next changes of the history when notes are asked for too: releases and notes in the order they changed, cut
 * at one place, so the mark speaks for both.
 */
function changesWithNotes(input: {
  database: Database;
  from: number;
  head: number;
  limit: number;
  maxBytes: number;
  releases: readonly { changed: number; release: NodeReleaseSummaryWriter }[];
}): {
  releases: NodeReleaseSummaryWriter[];
  failureNotes: ReleaseFailureNote[];
  end: number;
} {
  const { limit } = input;
  const notes = input.database
    .query(
      'SELECT changed, note FROM failure_notes WHERE changed > ? ORDER BY changed LIMIT ?',
    )
    .all(input.from, limit + 1)
    .map((row) => ({
      changed: NoteChangeSchema.parse(row).changed,
      note: parseStoredNote(row),
    }));
  const together = [...input.releases, ...notes].sort(
    (one, other) => one.changed - other.changed,
  );
  const taken = fitting(together.slice(0, limit), input.maxBytes);
  const last = taken.at(-1);
  return {
    releases: taken.flatMap((one) => ('release' in one ? [one.release] : [])),
    failureNotes: taken.flatMap((one) => ('note' in one ? [one.note] : [])),
    end:
      last === undefined || taken.length === together.length ? input.head : last.changed,
  };
}

function pageOf(
  database: Database,
  question: Question,
  place: Place,
  maxBytes: number,
): Omit<NodeReleaseHistoryPageWriter, 'schema'> {
  const { limit } = question;
  const { cursor, seen } = place;
  const state = releaseHistoryState(database);
  const changes = seen !== null;
  const mark = seen === null || seen === 'nothing' ? null : seen;
  /* A mark of another history, or of this one before it was put back from a copy, has seen nothing here. */
  const continued = mark === null ? null : mark[0] === state.id && mark[1] <= state.head;
  const from = mark !== null && continued === true ? mark[1] : 0;
  const condition = conditionOf(question, releasesHere(database));
  const asked = changes ? narrowed(condition, 'changed > ?', from) : condition;
  const { total, oldest } = TotalSchema.parse(
    database
      .query(
        `SELECT count(*) AS total, min(started) AS oldest FROM releases ${whereOf(asked)}`,
      )
      .get(...asked.values),
  );
  const paged =
    cursor === null ? asked : narrowed(asked, '(started, number) < (?, ?)', ...cursor);
  const rows = database
    .query(
      `SELECT number, started, changed, release FROM releases ${whereOf(paged)}
       ORDER BY ${changes ? 'changed' : 'started DESC, number DESC'} LIMIT ?`,
    )
    .all(...paged.values, limit + 1);
  const read = rows.map((row) => ({
    changed: PlaceRowSchema.parse(row).changed,
    release: summaryOf(parseStoredRelease(row), question.texts === true),
  }));
  const withNotes = question.failureNotes === true && keepsFailureNotes(database);
  const common = {
    total,
    continued,
    completeSince: state.completeSince,
    oldestAt: oldest,
  };
  if (changes && withNotes) {
    const { head } = state;
    const next = changesWithNotes({
      database,
      from,
      head,
      limit,
      maxBytes,
      releases: read,
    });
    return {
      ...common,
      releases: next.releases,
      failureNotes: next.failureNotes,
      nextCursor: null,
      mark: written('rhm1', [state.id, next.end]),
    };
  }
  const releases = fitting(
    read.slice(0, limit).map(({ release }) => release),
    maxBytes,
  );
  const last =
    rows.length > releases.length
      ? PlaceRowSchema.parse(rows[releases.length - 1])
      : null;
  return {
    ...common,
    releases,
    ...(withNotes ? { failureNotes: notesOf(database, releases) } : {}),
    nextCursor:
      last === null || changes ? null : written('rhc1', [last.started, last.number]),
    mark: written('rhm1', [
      state.id,
      changes && last !== null ? last.changed : state.head,
    ]),
  };
}

/**
 * The releases of this machine that answer the question, a page at a time: deployments and publications,
 * the failed ones and the copies of what it launched on another machine among them, since the machine keeps
 * them and without a term. The newest stand first, and
 * a question `after` a mark is answered with what changed since, the oldest change first. A machine without
 * a history answers with none and `completeSince: null`; one that cannot be read is thrown.
 */
export async function readNodeReleases(
  input: NodeReleaseHistoryReadInput = {},
  root = releaseHistoryRoot(),
  options: { maxBytes?: number } = {},
): Promise<NodeReleaseHistoryPageWriter> {
  const question = NodeReleaseHistoryReadInputSchema.parse(input);
  if (!isOneReleaseQuestion(question))
    throw new CodedError(
      'release-history-question-invalid',
      'release-history-question-invalid: ask with `cursor` or `after`, and of `node`, `allNodes` or `copies`',
    );
  const place = placeIn(question);
  const page = await readReleaseHistory(root, (database) => {
    /* One read transaction: the count, the page and the mark speak of the same moment. */
    database.run('BEGIN');
    const read = pageOf(
      database,
      question,
      place,
      options.maxBytes ?? Number.POSITIVE_INFINITY,
    );
    database.run('COMMIT');
    return read;
  });
  return {
    schema: RELEASE_HISTORY_PAGE_SCHEMA_ID,
    ...(page ?? {
      releases: [],
      total: 0,
      nextCursor: null,
      mark: null,
      continued: place.seen === null || place.seen === 'nothing' ? null : false,
      completeSince: null,
      oldestAt: null,
    }),
  };
}

/**
 * One release by its number, with what went into it. Several come back when one invocation published
 * several packages, none when the history does not have it.
 */
export async function readNodeRelease(
  id: string,
  root = releaseHistoryRoot(),
): Promise<NodeRelease[]> {
  const found = await readReleaseHistory(root, (database) =>
    database
      .query('SELECT release FROM releases WHERE id = ? ORDER BY number')
      .all(id)
      .map(parseStoredRelease),
  );
  return found ?? [];
}
