import type { Database } from 'bun:sqlite';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import {
  changeSqliteDatabase,
  readSqliteDatabase,
} from '../../../src/sqlite/database-file.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseRunIdentity } from '../contract/observation.ts';
import { type NodeRelease, NodeReleaseSchema } from './contract.ts';
import { type OpenReleaseCopy, type ReleaseLaunch, ReleaseLaunchSchema } from './copy.ts';
import {
  type ReleaseFailureNote,
  StoredFailureNoteSchema,
} from './failure-note-contract.ts';
import { withDerivedReleaseLinks } from './release-links.ts';

/*
 * The history of a machine is one SQLite file beside its journals. The journals are read by cursor and
 * pruned; this file keeps one short record of each release and nothing removes one. It is SQLite and not a
 * journal because it is asked by project, outcome and date, a page at a time with the whole count, and a
 * release is written several times before it ends.
 */
const HISTORY_FILE = 'releases.sqlite';
/** Raised when the tables change; `createTables` then brings an older file up. */
const HISTORY_FORMAT = 5;

/** The history lies beside the index of the observation, which is pruned, under the same node. */
export const releaseHistoryRootOf = (observationStateRoot: string): string =>
  path.join(path.dirname(observationStateRoot), 'release-history');

export const releaseHistoryFile = (root: string): string => path.join(root, HISTORY_FILE);

/** The copies whose main record has not ended yet, and how each is asked for. */
const LAUNCHED_TABLE = `CREATE TABLE IF NOT EXISTS launched (
    id TEXT NOT NULL,
    target TEXT NOT NULL,
    launch TEXT NOT NULL,
    PRIMARY KEY (id, target)
  ) STRICT`;

/** How far the history of another machine was read. */
const TAKEN_TABLE = `CREATE TABLE IF NOT EXISTS taken (
  node TEXT PRIMARY KEY, mark TEXT NOT NULL) WITHOUT ROWID`;

/**
 * Why releases failed, in the words of whoever found out. A note is a change of the history as a release is, so
 * one mark stands for both. The release it explains may be one the history does not have.
 */
const NOTES_TABLES = [
  `CREATE TABLE IF NOT EXISTS failure_notes (
    id TEXT PRIMARY KEY,
    release TEXT NOT NULL,
    changed INTEGER NOT NULL UNIQUE,
    note TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS failure_notes_by_release ON failure_notes (release, changed)',
];

/*
 * The releases of this machine and its copies of others, as `copies` asks for them. The column is computed, so an
 * earlier version that writes a record keeps it right, and indexed, because a page is asked for every few seconds
 * and must not sort the history.
 */
const HERE_COLUMN = `ALTER TABLE releases ADD COLUMN here INTEGER
  GENERATED ALWAYS AS (node = '' OR json_extract(release, '$.copy') IS NOT NULL) VIRTUAL`;
const HERE_INDEXES = [
  'CREATE INDEX IF NOT EXISTS releases_here_by_time ON releases (here, started, number)',
  'CREATE INDEX IF NOT EXISTS releases_here_by_change ON releases (here, changed)',
];

const TABLES = [
  `CREATE TABLE releases (
    number INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    target TEXT NOT NULL,
    kind TEXT NOT NULL,
    project TEXT NOT NULL,
    version TEXT,
    outcome TEXT NOT NULL,
    node TEXT NOT NULL DEFAULT '',
    started TEXT NOT NULL,
    changed INTEGER NOT NULL,
    release TEXT NOT NULL,
    UNIQUE (id, target)
  ) STRICT`,
  'CREATE INDEX releases_by_time ON releases (node, started, number)',
  'CREATE INDEX releases_by_project ON releases (project, started, number)',
  'CREATE UNIQUE INDEX releases_by_change ON releases (changed)',
  'CREATE INDEX releases_by_node_change ON releases (node, changed)',
  'CREATE TABLE followed (journal TEXT PRIMARY KEY, cursor TEXT NOT NULL) STRICT',
  'CREATE TABLE history (id TEXT NOT NULL, complete_since TEXT NOT NULL) STRICT',
  LAUNCHED_TABLE,
  TAKEN_TABLE,
  HERE_COLUMN,
  ...HERE_INDEXES,
  ...NOTES_TABLES,
];

const formatOf = (database: Database): number =>
  z.object({ user_version: z.int() }).parse(database.query('PRAGMA user_version').get())
    .user_version;

function createTables(database: Database, now: Date): void {
  const format = formatOf(database);
  if (format >= HISTORY_FORMAT) return;
  if (format === 0) {
    for (const statement of TABLES) database.run(statement);
    database
      .query('INSERT INTO history (id, complete_since) VALUES (?, ?)')
      .run(crypto.randomUUID(), now.toISOString());
  } else {
    if (format < 2) {
      database.run(
        'CREATE INDEX IF NOT EXISTS releases_by_node_change ON releases (node, changed)',
      );
    }
    if (format < 3) {
      /* Format 3 extracts repository and confirmed releaseUrl from journals still on disk. */
      database.run('DELETE FROM followed');
    }
    if (format < 4) {
      database.run(LAUNCHED_TABLE);
      database.run(TAKEN_TABLE);
      const columns = "SELECT 1 FROM pragma_table_xinfo('releases') WHERE name = 'here'";
      if (database.query(columns).get() === null) database.run(HERE_COLUMN);
      for (const index of HERE_INDEXES) database.run(index);
    }
    if (format < 5) for (const statement of NOTES_TABLES) database.run(statement);
  }
  database.run(`PRAGMA user_version = ${HISTORY_FORMAT}`);
}

/** Instants of one form sort as text. */
export const sortableInstant = (instant: string): string =>
  new Date(instant).toISOString();

/** What a release was made of apart from its number: one invocation may publish several packages. */
export function releaseTarget(identity: ReleaseRunIdentity): string {
  return canonicalDigest(
    'registry' in identity
      ? [identity.projectId, identity.registry, identity.packageName]
      : [identity.projectId, identity.deploymentId, identity.environment],
  );
}

const RowSchema = z.object({ release: z.string() });

/*
 * `unknown` is not written into the record: a version before it refuses the word, and with it the whole page.
 * The record keeps the last word that was heard, and the lost link beside it says the rest.
 */
const storedRelease = (release: NodeRelease): string =>
  JSON.stringify(
    release.outcome === 'unknown' ? { ...release, outcome: 'running' } : release,
  );

export function parseStoredRelease(row: unknown): NodeRelease {
  const release = withDerivedReleaseLinks(
    NodeReleaseSchema.parse(JSON.parse(RowSchema.parse(row).release)),
  );
  return release.outcome === 'running' && release.copy?.lostAt
    ? { ...release, outcome: 'unknown' }
    : release;
}

/** The history while one writer holds it; everything done through it is kept or dropped together. */
export interface ReleaseHistoryWriter {
  find(id: string, identity: ReleaseRunIdentity): NodeRelease | null;
  keep(release: NodeRelease): void;
  /** How to ask for the main record of a copy; `null` when nothing is left to ask. */
  ask(release: NodeRelease, launch: ReleaseLaunch | null): void;
  /** The last record of a journal the history has taken in; `null` before the first. */
  cursorOf(journal: string): string | null;
  follow(journal: string, cursor: string): void;
  /** The mark of the last page read from the history of another machine. */
  took(node: string, mark: string): void;
  findNote(id: string): ReleaseFailureNote | null;
  notesOf(release: string): ReleaseFailureNote[];
  /** What is known of the releases one invocation made. */
  releasesOf(id: string): NodeRelease[];
  keepNote(note: ReleaseFailureNote): void;
  /** Records were removed before the history took them in: it is complete from this instant only. */
  missed(at: Date): void;
}

/** The number of the last change; releases and failure notes are counted together. */
const LAST_CHANGE = `max((SELECT ifnull(max(changed), 0) FROM releases),
  (SELECT ifnull(max(changed), 0) FROM failure_notes))`;

export const parseStoredNote = (row: unknown): ReleaseFailureNote =>
  StoredFailureNoteSchema.parse(
    JSON.parse(z.object({ note: z.string() }).parse(row).note),
  );

/** Whether a version that keeps failure notes has written this history. */
export const keepsFailureNotes = (database: Database): boolean => formatOf(database) >= 5;

function writerOf(database: Database): ReleaseHistoryWriter {
  const select = database.query(
    'SELECT release FROM releases WHERE id = ? AND target = ?',
  );
  const upsert = database.query(
    `INSERT INTO releases (id, target, kind, project, version, outcome, node, started, release, changed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${LAST_CHANGE} + 1)
     ON CONFLICT (id, target) DO UPDATE SET version = excluded.version, outcome = excluded.outcome,
       node = excluded.node, started = excluded.started, release = excluded.release,
       changed = excluded.changed`,
  );
  return {
    find: (id, identity) => {
      const row = select.get(id, releaseTarget(identity));
      return row === null ? null : parseStoredRelease(row);
    },
    keep: (release) => {
      upsert.run(
        release.id,
        releaseTarget(release.identity),
        release.kind,
        release.identity.projectId,
        release.version,
        release.outcome,
        release.node ?? '',
        sortableInstant(release.startedAt),
        storedRelease(release),
      );
    },
    ask: ({ id, identity }, launch) => {
      const target = releaseTarget(identity);
      if (launch === null)
        database
          .query('DELETE FROM launched WHERE id = ? AND target = ?')
          .run(id, target);
      else
        database
          .query(
            'INSERT INTO launched (id, target, launch) VALUES (?, ?, ?) ON CONFLICT (id, target) DO UPDATE SET launch = excluded.launch',
          )
          .run(id, target, JSON.stringify(launch));
    },
    cursorOf: (journal) =>
      z
        .object({ cursor: z.string() })
        .nullable()
        .parse(
          database.query('SELECT cursor FROM followed WHERE journal = ?').get(journal),
        )?.cursor ?? null,
    follow: (journal, cursor) => {
      database
        .query(
          'INSERT INTO followed (journal, cursor) VALUES (?, ?) ON CONFLICT (journal) DO UPDATE SET cursor = excluded.cursor',
        )
        .run(journal, cursor);
    },
    took: (node, mark) => {
      database
        .query(
          'INSERT INTO taken (node, mark) VALUES (?, ?) ON CONFLICT (node) DO UPDATE SET mark = excluded.mark',
        )
        .run(node, mark);
    },
    findNote: (id) => {
      const row = database.query('SELECT note FROM failure_notes WHERE id = ?').get(id);
      return row === null ? null : parseStoredNote(row);
    },
    notesOf: (release) =>
      database
        .query('SELECT note FROM failure_notes WHERE release = ? ORDER BY changed')
        .all(release)
        .map(parseStoredNote),
    releasesOf: (id) =>
      database
        .query('SELECT release FROM releases WHERE id = ? ORDER BY number')
        .all(id)
        .map(parseStoredRelease),
    keepNote: (note) => {
      database
        .query(
          `INSERT INTO failure_notes (id, release, note, changed) VALUES (?, ?, ?, ${LAST_CHANGE} + 1)
           ON CONFLICT (id) DO UPDATE SET note = excluded.note, changed = excluded.changed`,
        )
        .run(note.id, note.release, JSON.stringify(note));
    },
    missed: (at) => {
      database.query('UPDATE history SET complete_since = ?').run(at.toISOString());
    },
  };
}

/** Changes the history in one transaction, and begins it on first use. */
export async function changeReleaseHistory<T>(
  root: string,
  action: (history: ReleaseHistoryWriter) => T,
  options: { now?: Date; dryRun?: boolean } = {},
): Promise<T> {
  await mkdirExactMode(root, { mode: 0o750, recursive: true });
  return await changeSqliteDatabase(releaseHistoryFile(root), (database) => {
    database.run('BEGIN IMMEDIATE');
    try {
      createTables(database, options.now ?? new Date());
      const result = action(writerOf(database));
      database.run(options.dryRun ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (error) {
      database.run('ROLLBACK');
      throw error;
    }
  });
}

/** The releases of this machine whose commits nobody has looked for: these, or every one that says where they lie. */
export async function readReleasesWithoutCommits(
  root: string,
  among: readonly { id: string; identity: ReleaseRunIdentity }[] | null,
): Promise<NodeRelease[]> {
  const without = "node = '' AND json_type(release, '$.commitCount') IS NULL";
  const rows = await readReleaseHistory(root, (database) => {
    if (among === null)
      return database
        .query(
          `SELECT release FROM releases WHERE ${without}
           AND (kind = 'deployment' OR json_type(release, '$.cwd') = 'text') ORDER BY number`,
        )
        .all();
    const one = database.query(
      `SELECT release FROM releases WHERE id = ? AND target = ? AND ${without}`,
    );
    return among.flatMap(({ id, identity }) => one.all(id, releaseTarget(identity)));
  });
  return (rows ?? []).map(parseStoredRelease);
}

/** The commit of the version of a package that came out before this one, whichever machine published it. */
export async function readPreviousPublication(
  root: string,
  { identity, startedAt }: NodeRelease,
): Promise<string | null> {
  const row = await readReleaseHistory(root, (database) =>
    database
      .query(
        `SELECT release FROM releases WHERE project = ? AND started < ? AND target = ?
           AND (outcome = 'verified' OR json_type(release, '$.publishedAt') = 'text')
         ORDER BY started DESC, number DESC LIMIT 1`,
      )
      .get(identity.projectId, sortableInstant(startedAt), releaseTarget(identity)),
  );
  return row === null || row === undefined ? null : parseStoredRelease(row).sha;
}

/** The journals the history follows, each with its last record it took in. */
export async function readFollowedJournals(root: string): Promise<Map<string, string>> {
  const rows = await readReleaseHistory(root, (database) =>
    database.query('SELECT journal, cursor FROM followed').all(),
  );
  return new Map(
    z
      .array(z.object({ journal: z.string(), cursor: z.string() }))
      .parse(rows ?? [])
      .map(({ journal, cursor }) => [journal, cursor]),
  );
}

/** The copies that still wait for the last word of their main record. */
export async function readOpenReleaseCopies(root: string): Promise<OpenReleaseCopy[]> {
  const rows = await readReleaseHistory(root, (database) =>
    formatOf(database) < 4
      ? []
      : database
          .query(
            'SELECT release, launch FROM launched JOIN releases USING (id, target) ORDER BY number',
          )
          .all(),
  );
  return (rows ?? []).map((row) => ({
    release: parseStoredRelease(row),
    launch: ReleaseLaunchSchema.parse(
      JSON.parse(z.object({ launch: z.string() }).parse(row).launch),
    ),
  }));
}

/** Where the last reading of the history of another machine ended; `null` before the first. */
export async function markTakenFrom(root: string, node: string): Promise<string | null> {
  const row = await readReleaseHistory(root, (database) =>
    formatOf(database) < 4
      ? null
      : database.query('SELECT mark FROM taken WHERE node = ?').get(node),
  );
  return z.object({ mark: z.string() }).nullable().parse(row)?.mark ?? null;
}

/** How many releases made on another machine are kept here. */
export async function countReleasesOf(root: string, node: string): Promise<number> {
  const row = await readReleaseHistory(root, (database) =>
    database.query('SELECT count(*) AS kept FROM releases WHERE node = ?').get(node),
  );
  return z.object({ kept: z.int() }).nullable().parse(row)?.kept ?? 0;
}

/** The copies of a machine that have no end yet, without the ones this machine asks for by itself. */
export async function readUnfinishedCopies(
  root: string,
  node: string,
): Promise<NodeRelease[]> {
  const rows = await readReleaseHistory(root, (database) =>
    formatOf(database) < 4
      ? []
      : database
          .query(
            `SELECT release FROM releases WHERE node = ? AND here = 1 AND outcome IN ('running', 'unknown')
              AND NOT EXISTS (SELECT 1 FROM launched WHERE launched.id = releases.id AND launched.target = releases.target)
              ORDER BY number`,
          )
          .all(node),
  );
  return (rows ?? []).map(parseStoredRelease);
}

const StateSchema = z.object({
  id: z.string(),
  completeSince: UtcInstantSchema,
  head: z.int().min(0),
});

/** Its own releases and its copies. A history no version with copies has written yet has no column for them. */
export const releasesHere = (database: Database): string =>
  formatOf(database) < 4 ? "node = ''" : 'here = 1';

/** Which history this is, since when it is complete, and the number of its last change. */
export const releaseHistoryState = (database: Database): z.infer<typeof StateSchema> =>
  StateSchema.parse(
    database
      .query(
        `SELECT id, complete_since AS completeSince,
          ${keepsFailureNotes(database) ? LAST_CHANGE : '(SELECT ifnull(max(changed), 0) FROM releases)'} AS head
          FROM history`,
      )
      .get(),
  );

/** Reads the history; `null` on a machine that has none yet. One that cannot be read is an error. */
export async function readReleaseHistory<T>(
  root: string,
  read: (database: Database) => T,
): Promise<T | null> {
  const file = releaseHistoryFile(root);
  try {
    return await readSqliteDatabase(file, (database) =>
      formatOf(database) === 0 ? null : read(database),
    );
  } catch (error) {
    throw new CodedError(
      'release-history-unreadable',
      `release-history-unreadable: ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
