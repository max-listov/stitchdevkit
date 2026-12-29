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
import { withDerivedReleaseLinks } from './release-links.ts';

/*
 * The history of a machine is one SQLite file beside its journals. The journals are read by cursor and
 * pruned; this file keeps one short record of each release and nothing removes one. It is SQLite and not a
 * journal because it is asked by project, outcome and date, a page at a time with the whole count, and a
 * release is written several times before it ends.
 */
const HISTORY_FILE = 'releases.sqlite';
/** Raised when the tables change; `createTables` then brings an older file up. */
const HISTORY_FORMAT = 3;

/** The history lies beside the index of the observation, which is pruned, under the same node. */
export const releaseHistoryRootOf = (observationStateRoot: string): string =>
  path.join(path.dirname(observationStateRoot), 'release-history');

const releaseHistoryFile = (root: string): string => path.join(root, HISTORY_FILE);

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

export const parseStoredRelease = (row: unknown): NodeRelease =>
  withDerivedReleaseLinks(
    NodeReleaseSchema.parse(JSON.parse(RowSchema.parse(row).release)),
  );

/** The history while one writer holds it; everything done through it is kept or dropped together. */
export interface ReleaseHistoryWriter {
  find(id: string, identity: ReleaseRunIdentity): NodeRelease | null;
  keep(release: NodeRelease): void;
  /** The last record of a journal the history has taken in; `null` before the first. */
  cursorOf(journal: string): string | null;
  follow(journal: string, cursor: string): void;
  /** Records were removed before the history took them in: it is complete from this instant only. */
  missed(at: Date): void;
}

function writerOf(database: Database): ReleaseHistoryWriter {
  const select = database.query(
    'SELECT release FROM releases WHERE id = ? AND target = ?',
  );
  const upsert = database.query(
    `INSERT INTO releases (id, target, kind, project, version, outcome, node, started, release, changed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT ifnull(max(changed), 0) + 1 FROM releases))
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
        JSON.stringify(release),
      );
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

const StateSchema = z.object({
  id: z.string(),
  completeSince: UtcInstantSchema,
  head: z.int().min(0),
});

/** Which history this is, since when it is complete, and the number of its last change. */
export const releaseHistoryState = (database: Database): z.infer<typeof StateSchema> =>
  StateSchema.parse(
    database
      .query(
        `SELECT id, complete_since AS completeSince,
          (SELECT ifnull(max(changed), 0) FROM releases) AS head FROM history`,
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
