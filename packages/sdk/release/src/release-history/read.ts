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
import {
  parseStoredRelease,
  readReleaseHistory,
  releaseHistoryRootOf,
  releaseHistoryState,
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

function conditionOf(question: Question): Condition {
  const { id, project, kind, outcomes, version, since, until, node, allNodes } = question;
  const where: string[] = [];
  const values: SQLQueryBindings[] = [];
  const add = (text: string, ...bound: SQLQueryBindings[]): void => {
    where.push(text);
    values.push(...bound);
  };
  if (id !== undefined) add('id = ?', id);
  if (node !== undefined) add('node = ?', node);
  else if (id === undefined && allNodes !== true) add("node = ''");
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
  const { purpose, contents, workItems, ...common } = release;
  return {
    ...common,
    summary: contents.find((content) => content.summary !== null)?.summary ?? purpose,
    ...(texts ? { purpose, contents, workItems } : {}),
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

/** The releases of a page that fit into `maxBytes`, and one at least: a page never stands still. */
function fitting(
  releases: readonly NodeReleaseSummaryWriter[],
  maxBytes: number,
): NodeReleaseSummaryWriter[] {
  let bytes = 0;
  const over = releases.findIndex((release) => {
    bytes += Buffer.byteLength(JSON.stringify(release));
    return bytes > maxBytes;
  });
  return releases.slice(0, over === -1 ? releases.length : Math.max(1, over));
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
  const asked = changes
    ? narrowed(conditionOf(question), 'changed > ?', from)
    : conditionOf(question);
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
  const releases = fitting(
    rows
      .slice(0, limit)
      .map((row) => summaryOf(parseStoredRelease(row), question.texts === true)),
    maxBytes,
  );
  const last =
    rows.length > releases.length
      ? PlaceRowSchema.parse(rows[releases.length - 1])
      : null;
  return {
    releases,
    total,
    nextCursor:
      last === null || changes ? null : written('rhc1', [last.started, last.number]),
    mark: written('rhm1', [
      state.id,
      changes && last !== null ? last.changed : state.head,
    ]),
    continued,
    completeSince: state.completeSince,
    oldestAt: oldest,
  };
}

/**
 * The releases of this machine that answer the question, a page at a time: deployments and publications,
 * the failed ones among them, since the machine keeps them and without a term. The newest stand first, and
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
      'release-history-question-invalid: ask with `cursor` or `after`, and of `node` or `allNodes`',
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
